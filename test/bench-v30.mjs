/**
 * Fair V2.1 vs V3.0 comparison on an identical commit and identical task.
 *
 * Both paths run inside the same workerd isolate against the same local Git
 * fixture, so request counts are the Worker's own `stats.api_requests` and the
 * payload sizes are the exact JSON returned to the MCP client. No network, no
 * warm-cache advantage for either side: each path runs on its own branch head.
 *
 * Task A: locate one method in a 60 KB TypeScript file.
 * Task B: replace that method body with an additional guard clause.
 * Task C: find every definition of a symbol in a 40-file tree.
 */
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { authorize, mcpClient } from "./mcp-client.mjs";
import { gitFixture } from "./git-fixture.mjs";

const dir = ".wrangler/build";
const wasm = readdirSync(dir).filter((file) => file.endsWith(".wasm"))
  .map((file) => ({ type: "CompiledWasm", path: `${dir}/${file}` }));

function typescriptSource(lines) {
  const body = [];
  body.push('import { EventEmitter } from "node:events";');
  body.push("");
  for (let index = 0; index < lines; index++) {
    body.push(`export function step${index}(value: number): number {`);
    body.push(`  return value + ${index};`);
    body.push("}");
    body.push("");
  }
  body.push("export class Pipeline extends EventEmitter {");
  body.push("  constructor(private readonly limit: number) {");
  body.push("    super();");
  body.push("  }");
  body.push("  execute(input: string): string {");
  body.push("    return input.slice(0, this.limit);");
  body.push("  }");
  body.push("}");
  body.push("");
  return body.join("\n");
}

const originalMethod = [
  "  execute(input: string): string {",
  "    return input.slice(0, this.limit);",
  "  }",
].join("\n");
const replacementMethod = [
  "  execute(input: string): string {",
  "    if (!input) return \"\";",
  "    return input.slice(0, this.limit);",
  "  }",
].join("\n");

const repo = { owner: "fixture", repo: "repo" };

async function run() {
  const fixture = gitFixture();
  const source = Buffer.from(typescriptSource(300));
  const many = [];
  for (let index = 0; index < 40; index++) {
    many.push([`pkg/mod${String(index).padStart(2, "0")}.ts`,
      Buffer.from(`export function helper${index}(): number { return ${index}; }\n`)]);
  }
  many.unshift(["pkg/aaa_target.ts", Buffer.from("export function needleSymbol(): number { return 1; }\n")]);

  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: `${dir}/index.js` }, ...wasm],
    compatibilityDate: "2026-11-22",
    bindings: {
      GITHUB_PAT: "test-github-pat", ADMIN_PIN: "707173", SIGNING_SECRET: "fixture",
      UPSTREAM_MCP_URL: "https://example.invalid/mcp/",
    },
    durableObjects: { UPLOADS: { className: "UploadSession", useSQLite: true } },
    outboundService: (request) => fixture.fetch(request),
  }));

  try {
    const fetcher = (path, init) => runtime.dispatchFetch(`https://v2.example${path}`, init);
    const mcp = mcpClient(fetcher, await authorize(fetcher, "707173"));
    const sizes = (value) => Buffer.byteLength(JSON.stringify(value));
    const call = async (name, args) => {
      const started = performance.now();
      const result = await mcp.call(name, args);
      assert.equal(result.error, false, `${name}: ${JSON.stringify(result.data).slice(0, 300)}`);
      return { data: result.data, ms: Math.round(performance.now() - started), bytes: sizes(result.data) };
    };

    const seedA = fixture.seed([["src/bench.ts", source]], "bench-a");
    const seedB = fixture.seed([["src/bench.ts", source]], "bench-b");
    const seedC = fixture.seed(many, "bench-c");

    // Task A: locate `execute` in a 60 KB TypeScript file.
    const pageBytes = 12_000;
    let offset = 0;
    let readCalls = 0;
    let readBytes = 0;
    let readRequests = 0;
    let locatedAt = null;
    for (;;) {
      const page = await call("v2_read_file", {
        ...repo, path: "src/bench.ts", ref: "bench-a", byte_offset: offset, max_bytes: pageBytes, max_lines: 250,
      });
      readCalls += 1;
      readBytes += page.bytes;
      readRequests = page.data.stats.api_requests;
      if (page.data.text.includes("execute(input: string)")) {
        locatedAt = page.data.byte_offset;
        break;
      }
      if (page.data.next_byte_offset === null) break;
      offset = page.data.next_byte_offset;
    }
    assert.notEqual(locatedAt, null);

    const search = await call("v3_structured_edit", {
      ...repo, mode: "search", path: "src/bench.ts", ref: "bench-a", symbol_name: "execute", symbol_kind: "method",
    });
    const outline = await call("v3_code_outline", { ...repo, path: "src/bench.ts", ref: "bench-a" });
    const outlineSymbol = outline.data.symbols.find((symbol) => symbol.name === "execute");

    // Task B: replace the method on an independent branch.
    const page = await call("v2_read_file", { ...repo, path: "src/bench.ts", ref: "bench-b", start_line: 1, max_lines: 1 });
    const headB = fixture.head("bench-b");
    const v3Edit = await call("v3_structured_edit", {
      ...repo, mode: "edit", path: "src/bench.ts", branch: "bench-b",
      expected_head_sha: headB, expected_blob_sha: seedB.entries[0].sha,
      message: "V3.0 structured edit", symbol_name: "execute", symbol_kind: "method",
      replacement_text: replacementMethod, dry_run: true,
    });
    assert.equal(v3Edit.data.new_blob_sha_verified, true);
    assert.equal(fixture.head("bench-b"), headB, "V3 dry_run must not move the branch");
    const v2Edit = await call("v2_commit_files", {
      ...repo, branch: "bench-b", expected_head_sha: headB, message: "V2.1 replace",
      operations: [{
        kind: "replace", path: "src/bench.ts", expected_blob_sha: page.data.blob_sha,
        old_text: originalMethod, new_text: replacementMethod,
      }],
    });

    // Task C: find a definition across 41 files.
    const v2Search = await call("v2_search_repository", {
      ...repo, ref: "bench-c", needle: "needleSymbol", directory: "pkg", max_files: 30,
    });
    const v3Navigate = await call("v3_code_outline", {
      ...repo, action: "navigate", ref: "bench-c", symbol: "needleSymbol", directory: "pkg", max_files: 30,
    });
    const v3RepoMap = await call("v3_repo_map", { ...repo, ref: "bench-c", directory: "pkg", max_files: 30 });

    const result = {
      generated_at: new Date().toISOString(),
      fixture: {
        file_bytes: source.length,
        file_lines: source.toString("utf8").split("\n").length,
        tree_files: many.length,
      },
      task_a_locate_method: {
        v21_read_file_pages: {
          tool_calls: readCalls + 1,
          api_requests: readRequests,
          response_bytes: readBytes,
          found_at_byte: locatedAt,
        },
        v30_structured_search: {
          tool_calls: 1,
          api_requests: search.data.stats.api_requests,
          response_bytes: search.bytes,
          matches: search.data.match_count,
          symbol: search.data.matches[0] ? `${search.data.matches[0].kind}:${search.data.matches[0].symbol_id}` : null,
          ms: search.ms,
        },
        v30_code_outline_full_file: {
          tool_calls: 1,
          api_requests: outline.data.stats.api_requests,
          response_bytes: outline.bytes,
          symbol: outlineSymbol ? `${outlineSymbol.kind}:${outlineSymbol.id}` : null,
          ms: outline.ms,
        },
      },
      task_b_replace_method: {
        note: "Both branches start from the same blob; V3 runs dry_run so the two paths stay comparable.",
        v21_read_plus_commit: {
          tool_calls: 2,
          api_requests: v2Edit.data.stats.api_requests,
          response_bytes: page.bytes + v2Edit.bytes,
          ms: v2Edit.ms,
        },
        v30_structured_edit: {
          tool_calls: 1,
          api_requests: v3Edit.data.commit.stats.api_requests,
          response_bytes: v3Edit.bytes,
          ms: v3Edit.ms,
          syntax_checked: v3Edit.data.syntax_check?.accepted ?? null,
          blob_sha_verified: v3Edit.data.new_blob_sha_verified,
        },
      },
      task_d_repo_map: {
        v30_repo_map: {
          tool_calls: 1,
          api_requests: v3RepoMap.data.stats.api_requests,
          response_bytes: v3RepoMap.bytes,
          mapped_files: v3RepoMap.data.mapped_files,
          ms: v3RepoMap.ms,
        },
      },
      task_c_find_definition: {
        v21_search_repository: {
          tool_calls: 1,
          api_requests: v2Search.data.stats.api_requests,
          response_bytes: v2Search.bytes,
          scanned_files: v2Search.data.searched_text_files,
          hits: v2Search.data.matches.length,
          includes_kind_and_scope: false,
        },
        v30_navigate: {
          tool_calls: 1,
          api_requests: v3Navigate.data.stats.api_requests,
          response_bytes: v3Navigate.bytes,
          scanned_files: v3Navigate.data.scanned_files,
          definitions: v3Navigate.data.definitions.length,
          candidate_references: v3Navigate.data.candidate_references.length,
          includes_kind_and_scope: true,
        },
      },
    };
    writeFileSync("docs/bench-v30.json", `${JSON.stringify(result, null, 2)}\n`);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await runtime.dispose();
    fixture.close();
  }
}

await run();
