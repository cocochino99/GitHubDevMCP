import { beforeAll, describe, expect, it } from "vitest";
import { gitBlobSha, utf8 as bytesUtf8 } from "../src/v2/bytes";
import { ObjectCache } from "../src/v2/cache";
import { commitFiles } from "../src/v2/commit";
import { ToolError } from "../src/v2/errors";
import { readFile, searchRepository } from "../src/v2/files";
import type { GitHub } from "../src/v2/github";
import { V3_MAX_OUTLINE_BYTES, V3_PAGE_PARSE_BYTES, VERSION } from "../src/v2/limits";
import { countLines, extractFileOutline } from "../src/v3/parser";
import { QUERY_VERSION } from "../src/v3/queries";
import { buildRepoMap } from "../src/v3/repomap";
import { evaluateSyntaxRegression } from "../src/v3/structured";
import { editStructured, searchStructured } from "../src/v3/structured";
import { outlineFile } from "../src/v3/symbols";
import type { SyntaxDiagnostic } from "../src/v3/types";
import { loadRealGrammars } from "./helpers/wasm-node";

const COMMIT_SHA = "1".repeat(40);
const TREE_SHA = "2".repeat(40);
const utf8 = new TextEncoder();

function shaFor(n: number): string {
  return n.toString(16).padStart(40, "0");
}

function makeDiag(code: string, line: number, col = 0): SyntaxDiagnostic {
  const pos = { line, column_utf16: col, column_utf8: col, byte_offset: line * 10 + col };
  return { severity: "error", code, message: code, range: { start: pos, end: pos } };
}

function makeMockGit(opts: {
  files: Record<string, string>;
  trees?: Record<string, { path: string; type: "blob" | "tree"; sha: string; mode: string; size?: number }[]>;
  failBlobs?: Set<string>;
  treeTooLarge?: boolean;
  cache?: ObjectCache;
}) {
  const cache = opts.cache ?? new ObjectCache("test-fp");
  const blobBySha = new Map<string, string>();
  const shaByPath = new Map<string, string>();
  const shaByText = new Map<string, string>();
  const state = { commit: COMMIT_SHA };
  const recursiveEntries: { path: string; type: "blob" | "tree"; sha: string; mode: string; size?: number }[] = [];
  let idx = 1;
  for (const [path, text] of Object.entries(opts.files)) {
    // Git deduplicates identical content, so identical files share one Blob SHA.
    let sha = shaByText.get(text);
    if (!sha) {
      sha = shaFor(idx++);
      shaByText.set(text, sha);
      blobBySha.set(sha, text);
    }
    shaByPath.set(path, sha);
    recursiveEntries.push({ path, type: "blob", sha, mode: "100644", size: utf8.encode(text).length });
  }
  const writeCalls = { createBlob: 0, createTree: 0, createCommitFromTree: 0, publish: 0 };
  const git = {
    getCache: async () => cache,
    getRepoKey: () => "owner/repo",
    stats: async () => ({
      api_requests: 0,
      cache: cache.snapshot(),
      graphql_batches: 0,
      graphql_retries: 0,
      blob_downloads: 0,
    }),
    head: async () => state.commit,
    commit: async () => ({ sha: COMMIT_SHA, tree: { sha: TREE_SHA }, parents: [] }),
    snapshotFromCommit: async () => ({
      commit: state.commit,
      tree: TREE_SHA,
      entry: async (p: string) => {
        const sha = shaByPath.get(p);
        if (!sha) return undefined;
        return { path: p, type: "blob", sha, mode: "100644", size: utf8.encode(blobBySha.get(sha)!).length };
      },
    }),
    snapshot: async () => ({
      commit: state.commit,
      tree: TREE_SHA,
      entry: async (p: string) => {
        const sha = shaByPath.get(p);
        if (!sha) return undefined;
        return { path: p, type: "blob", sha, mode: "100644", size: utf8.encode(blobBySha.get(sha)!).length };
      },
    }),
    tree: async (_sha: string, recursive: boolean) => {
      if (recursive && opts.treeTooLarge) {
        throw new ToolError("tree_too_large", "Tree exceeds limit.");
      }
      if (!recursive && opts.trees?.nonRecursive) return opts.trees.nonRecursive;
      return opts.trees?.recursive ?? recursiveEntries;
    },
    blobTexts: async (_commit: string, items: { sha: string }[]) => {
      const out = new Map<string, { ok: true; text: string } | { ok: false; reason: string }>();
      for (const item of items) {
        if (opts.failBlobs?.has(item.sha)) out.set(item.sha, { ok: false, reason: "error" });
        else if (blobBySha.has(item.sha)) out.set(item.sha, { ok: true, text: blobBySha.get(item.sha)! });
      }
      return out;
    },
    blob: async (sha: string) => {
      if (opts.failBlobs?.has(sha)) throw new Error("boom");
      const text = blobBySha.get(sha);
      if (text === undefined) throw new Error("missing");
      return utf8.encode(text);
    },
    blobBytes: async (sha: string) => {
      const text = blobBySha.get(sha);
      if (text === undefined) throw new Error("missing");
      return new Uint8Array(utf8.encode(text));
    },
    metadata: async () => ({ node_id: "R_1" }),
    createBlob: async () => { writeCalls.createBlob += 1; return "3".repeat(40); },
    createTree: async () => { writeCalls.createTree += 1; return "4".repeat(40); },
    createCommitFromTree: async () => { writeCalls.createCommitFromTree += 1; return "5".repeat(40); },
    publish: async () => { writeCalls.publish += 1; },
  };
  return { git: git as unknown as GitHub, shaByPath, writeCalls, cache, state };
}

describe("V3.0.1 regression suite", () => {
  beforeAll(async () => {
    await loadRealGrammars();
  });

  it("keeps the V3.0.1 query ABI under V3.1.0", () => {
    expect(VERSION).toBe("3.1.0");
    expect(QUERY_VERSION).toMatch(/^v3\.0\.1/);
  });

  it("paginates 56 Python files with keywords without skipping or duplicating any file", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 56; i++) {
      const name = i === 55 ? `mod_${String(i).padStart(2, "0")}_target_kw.py` : `mod_${String(i).padStart(2, "0")}.py`;
      files[name] = `def fn_${i}():\n    return ${i}\n`;
    }
    const { git } = makeMockGit({ files });
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = await buildRepoMap(git, { keywords: ["target_kw"], max_files: 20, after_path: cursor });
      pages += 1;
      for (const f of page.files) {
        expect(seen.has(f.path)).toBe(false);
        seen.add(f.path);
      }
      if (!page.has_more) {
        expect(page.next_after_path).toBeNull();
        break;
      }
      cursor = page.next_after_path!;
      expect(pages).toBeLessThan(10);
    }
    expect(seen.size).toBe(56);
    expect(pages).toBe(3);
  });

  it("enforces cold parse byte budget, isolates single large files, distinguishes warm cache, and reports fetch errors", async () => {
    const pad = "x = 1\n".repeat(35_000); // ~210 KiB
    const big = "y = 2\n".repeat(70_000); // ~420 KiB (> 384 KiB, <= 1 MiB)
    const files = {
      "a_first.py": pad,
      "b_second.py": pad,
      "c_big_single.py": big,
      "d_fail.py": "def broken_fetch():\n    pass\n",
    };
    const failBlobs = new Set<string>();
    const { git, shaByPath } = makeMockGit({ files, failBlobs });
    failBlobs.add(shaByPath.get("d_fail.py")!);

    const p1 = await buildRepoMap(git, { max_files: 10 });
    expect(p1.files.map((f) => f.path)).toEqual(["a_first.py"]);
    expect(p1.page_limited_by).toBe("parse_bytes");
    expect(p1.cold_parsed_bytes).toBeLessThanOrEqual(V3_PAGE_PARSE_BYTES);
    expect(p1.has_more).toBe(true);

    const p2 = await buildRepoMap(git, { max_files: 10, after_path: p1.next_after_path! });
    expect(p2.files.map((f) => f.path)).toEqual(["b_second.py"]);
    expect(p2.has_more).toBe(true);

    const p3 = await buildRepoMap(git, { max_files: 10, after_path: p2.next_after_path! });
    expect(p3.files.map((f) => f.path)).toEqual(["c_big_single.py"]);
    expect(p3.cold_parsed_bytes).toBeGreaterThan(V3_PAGE_PARSE_BYTES);
    expect(p3.cold_parsed_bytes).toBeLessThanOrEqual(V3_MAX_OUTLINE_BYTES);

    const p4 = await buildRepoMap(git, { max_files: 10, after_path: p3.next_after_path! });
    expect(p4.omitted.some((o) => o.path === "d_fail.py" && o.reason === "fetch_error")).toBe(true);
    expect(p4.has_more).toBe(false);

    // Warm cache re-run serves a_first.py + b_second.py together without cold-parse budget cut.
    const warm = await buildRepoMap(git, { max_files: 2 });
    expect(warm.cached_files).toBe(2);
    expect(warm.parsed_files).toBe(0);
    expect(warm.cold_parsed_bytes).toBe(0);
  });

  it("extracts TS/JS top-level const declarations safely while excluding let/var and deduplicating arrow functions", async () => {
    const ts = [
      'export const VERSION_TAG = "3.0.1";',
      "const defaultTimeout: number = 5000;",
      "export const alpha = 1, beta = 2;",
      "const { host, port: serverPort } = config;",
      "const [firstItem, ...restItems] = items;",
      "export const handler = () => 42;",
      "let mutableCounter = 0;",
      "var legacyFlag = true;",
    ].join("\n");
    const outline = await extractFileOutline({
      path: "src/sample.ts",
      commit_sha: COMMIT_SHA,
      blob_sha: shaFor(99),
      language: "typescript",
      text: ts,
    });
    const byName = new Map(outline.symbols.map((s) => [s.name, s]));
    expect(byName.get("VERSION_TAG")?.kind).toBe("constant");
    expect(byName.get("defaultTimeout")?.kind).toBe("constant");
    expect(byName.get("alpha")?.kind).toBe("constant");
    expect(byName.get("beta")?.kind).toBe("constant");
    expect(byName.get("host")?.kind).toBe("constant");
    expect(byName.get("serverPort")?.kind).toBe("constant");
    expect(byName.get("port")).toBeUndefined();
    expect(byName.get("firstItem")?.kind).toBe("constant");
    expect(byName.get("restItems")?.kind).toBe("constant");
    expect(byName.get("handler")?.kind).toBe("function");
    expect(outline.symbols.filter((s) => s.name === "handler")).toHaveLength(1);
    expect(byName.get("mutableCounter")).toBeUndefined();
    expect(byName.get("legacyFlag")).toBeUndefined();
    // Multi-declarator ranges must not overlap so structured edit cannot clobber sibling bindings.
    const alphaRange = byName.get("alpha")!.enclosing_range;
    const betaRange = byName.get("beta")!.enclosing_range;
    expect(alphaRange.end.byte_offset).toBeLessThan(betaRange.start.byte_offset);
  });

  it("filters directories out of list_only suffix results and handles non-recursive fallback cleanly", async () => {
    const { git } = makeMockGit({
      files: {},
      trees: {
        recursive: [
          { path: "a_dir", type: "tree", sha: shaFor(1), mode: "040000" },
          { path: "a_dir/one.ts", type: "blob", sha: shaFor(2), mode: "100644", size: 10 },
          { path: "b_dir", type: "tree", sha: shaFor(3), mode: "040000" },
          { path: "b_dir/two.ts", type: "blob", sha: shaFor(4), mode: "100644", size: 10 },
        ],
      },
    });
    const res = await searchRepository(git, { owner: "o", repo: "r", list_only: true, suffix: ".ts", max_files: 2 });
    if (!("entries" in res)) throw new Error("expected list_only");
    expect(res.entries.map((e) => e.path)).toEqual(["a_dir/one.ts", "b_dir/two.ts"]);
    expect(res.entries.every((e) => e.type === "blob")).toBe(true);

    const { git: bigGit } = makeMockGit({
      files: {},
      treeTooLarge: true,
      trees: {
        nonRecursive: [
          { path: "src", type: "tree", sha: shaFor(10), mode: "040000" },
          { path: "README.md", type: "blob", sha: shaFor(11), mode: "100644", size: 20 },
        ],
      },
    });
    const fallback = await searchRepository(bigGit, { owner: "o", repo: "r", list_only: true });
    expect((fallback as { fallback_non_recursive?: boolean }).fallback_non_recursive).toBe(true);
    expect((fallback as { recursive?: boolean }).recursive).toBe(false);
    await expect(
      searchRepository(bigGit, { owner: "o", repo: "r", list_only: true, suffix: ".ts" }),
    ).rejects.toMatchObject({ code: "tree_too_large" });
  });

  it("detects syntax regressions across line shifts, error swaps, and 40-diagnostic cap uncertainty", () => {
    const shifted = evaluateSyntaxRegression(
      [makeDiag("tree_sitter_syntax_error", 10, 2)],
      [makeDiag("tree_sitter_syntax_error", 13, 2)],
      [{ startLine: 2, endLine: 4, lineDelta: 3 }],
    );
    expect(shifted.status).toBe("clean");

    const swapped = evaluateSyntaxRegression(
      [makeDiag("tree_sitter_syntax_error", 5, 0)],
      [makeDiag("tree_sitter_missing_node", 5, 4)],
      [{ startLine: 5, endLine: 5, lineDelta: 0 }],
    );
    expect(swapped.status).toBe("regression");
    expect(swapped.introduced).toHaveLength(1);

    const cappedBefore = Array.from({ length: 40 }, (_, i) => makeDiag("tree_sitter_syntax_error", i + 1, 0));
    const capped = evaluateSyntaxRegression(cappedBefore, cappedBefore, []);
    expect(capped.status).toBe("uncertain");
  });

  it("rejects expectedBlobShas mismatch in commitFiles BEFORE any remote GitHub write", async () => {
    const { git, shaByPath, writeCalls } = makeMockGit({ files: { "a.txt": "hello\n" } });
    await expect(
      commitFiles(
        git,
        {
          owner: "o",
          repo: "r",
          branch: "main",
          expected_head_sha: COMMIT_SHA,
          message: "test",
          operations: [{ kind: "replace", path: "a.txt", expected_blob_sha: shaByPath.get("a.txt")!, old_text: "hello", new_text: "world" }],
        },
        async () => new Uint8Array(),
        { expectedBlobShas: { "a.txt": "f".repeat(40) } },
      ),
    ).rejects.toMatchObject({ code: "blob_sha_mismatch" });
    expect(writeCalls).toEqual({ createBlob: 0, createTree: 0, createCommitFromTree: 0, publish: 0 });
  });

  it("unifies total_lines across V2 readFile and V3 outlineFile and supports compact outline options", async () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\r\n")).toBe(1);
    expect(countLines("a\nb\n")).toBe(2);

    const sample = 'import { x } from "./dep";\nexport const A = 1;\nexport const B = 2;\n';
    const { git } = makeMockGit({ files: { "mod.ts": sample } });
    const v2Read = await readFile(git, { owner: "o", repo: "r", path: "mod.ts" });
    const v3Outline = await outlineFile(git, {
      path: "mod.ts",
      include_exports: false,
      compact_imports: true,
      max_symbols: 1,
    });
    expect(v2Read.total_lines).toBe(3);
    expect(v3Outline.total_lines).toBe(3);
    expect(v3Outline.exports).toEqual([]);
    expect(v3Outline.imports).toEqual([]);
    expect(v3Outline.imports_compact).toEqual(["./dep"]);
    expect(v3Outline.symbols).toHaveLength(1);
    expect(v3Outline.symbols_truncated).toBe(true);
    expect(v3Outline.total_symbols).toBe(2);
  });

  it("returns the requested path and snapshot when identical content comes from cache", async () => {
    const body = "export const shared = 1;\n";
    const { git, shaByPath, state } = makeMockGit({
      files: { "a/shared.ts": body, "b/shared.ts": body },
    });
    expect(shaByPath.get("a/shared.ts")).toBe(shaByPath.get("b/shared.ts"));

    const first = await outlineFile(git, { path: "a/shared.ts" });
    const second = await outlineFile(git, { path: "b/shared.ts" });
    expect(first.path).toBe("a/shared.ts");
    expect(second.path).toBe("b/shared.ts");
    expect(second.blob_sha).toBe(shaByPath.get("b/shared.ts"));
    expect(second.stats.cache.hits).toBeGreaterThanOrEqual(1);

    state.commit = "9".repeat(40);
    const moved = await outlineFile(git, { path: "b/shared.ts", ref: "acceptance" });
    expect(moved.commit_sha).toBe("9".repeat(40));
    expect(moved.path).toBe("b/shared.ts");
    expect(moved.blob_sha).toBe(shaByPath.get("b/shared.ts"));
    expect(moved.stats.cache.hits).toBeGreaterThanOrEqual(1);
  });

  it("refuses structured edits when the symbol cap truncates the outline", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 420; i++) lines.push(`export function f${i}(): number { return ${i}; }`);
    const { git, shaByPath, writeCalls, state } = makeMockGit({ files: { "huge.ts": lines.join("\n") + "\n" } });

    const outline = await outlineFile(git, { path: "huge.ts" });
    expect(outline.truncated).toBe(true);
    expect(outline.symbols).toHaveLength(400);

    const error = await editStructured(
      git,
      {
        owner: "o", repo: "r", branch: "main", expected_head_sha: state.commit,
        expected_blob_sha: shaByPath.get("huge.ts")!, path: "huge.ts", message: "truncated",
        symbol_name: "f0", replacement_text: "export function f0(): number { return 0; }",
      },
      async () => new Uint8Array(),
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(ToolError);
    expect(error.code).toBe("outline_truncated");
    expect(writeCalls).toEqual({ createBlob: 0, createTree: 0, createCommitFromTree: 0, publish: 0 });
  });

  it("treats duplicate declarations as ambiguous instead of editing one silently", async () => {
    const ts = [
      "export function dup(a: string): string { return a; }",
      "export function dup(a: number): number { return a; }",
      "",
    ].join("\n");
    const { git, shaByPath, writeCalls, state } = makeMockGit({ files: { "dup.ts": ts } });

    const error = await editStructured(
      git,
      {
        owner: "o", repo: "r", branch: "main", expected_head_sha: state.commit,
        expected_blob_sha: shaByPath.get("dup.ts")!, path: "dup.ts", message: "ambiguous",
        symbol_name: "dup", replacement_text: "export function dup(): void {}",
      },
      async () => new Uint8Array(),
    ).catch((caught) => caught);
    expect(error).toBeInstanceOf(ToolError);
    expect(error.code).toBe("structured_match_conflict");
    expect(error.details.found_matches).toBe(2);
    expect(writeCalls).toEqual({ createBlob: 0, createTree: 0, createCommitFromTree: 0, publish: 0 });
  });

  it("edits only the body of an overloaded declaration and leaves its signatures intact", async () => {
    const ts = [
      "export function pick(a: string): string;",
      "export function pick(a: number): number;",
      "export function pick(a: any): any { return a; }",
      "",
    ].join("\n");
    const { git, shaByPath, state } = makeMockGit({ files: { "pick.ts": ts } });

    const found = await searchStructured(git, {
      owner: "o", repo: "r", path: "pick.ts", symbol_name: "pick",
    });
    expect(found.match_count).toBe(1);
    expect(found.matches[0].enclosing_range.start.line).toBe(3);

    const preview = await editStructured(
      git,
      {
        owner: "o", repo: "r", branch: "main", expected_head_sha: state.commit,
        expected_blob_sha: shaByPath.get("pick.ts")!, path: "pick.ts", message: "body only",
        symbol_name: "pick", replacement_text: "export function pick(a: any): any { return a ?? null; }",
        dry_run: true,
      },
      async () => new Uint8Array(),
    );
    expect(preview.new_blob_sha_verified).toBe(true);
    const expectedText = [
      "export function pick(a: string): string;",
      "export function pick(a: number): number;",
      "export function pick(a: any): any { return a ?? null; }",
      "",
    ].join("\n");
    expect(preview.expected_new_blob_sha).toBe(await gitBlobSha(bytesUtf8.encode(expectedText)));
  });

  it("edits one destructured binding without touching sibling bindings", async () => {
    const text = "const { host, port: serverPort } = config;\nexport const keep = 1;\n";
    const { git, shaByPath, state } = makeMockGit({ files: { "destructure.ts": text } });

    const found = await searchStructured(git, {
      owner: "o", repo: "r", path: "destructure.ts", symbol_name: "host",
    });
    expect(found.match_count).toBe(1);
    expect(found.matches[0].kind).toBe("constant");

    const preview = await editStructured(
      git,
      {
        owner: "o", repo: "r", branch: "main", expected_head_sha: state.commit,
        expected_blob_sha: shaByPath.get("destructure.ts")!, path: "destructure.ts",
        message: "rename binding", symbol_name: "host", replacement_text: "hostname", dry_run: true,
      },
      async () => new Uint8Array(),
    );
    expect(preview.new_blob_sha_verified).toBe(true);

    const expectedText = "const { hostname, port: serverPort } = config;\nexport const keep = 1;\n";
    expect(preview.expected_new_blob_sha).toBe(await gitBlobSha(bytesUtf8.encode(expectedText)));
  });
});
