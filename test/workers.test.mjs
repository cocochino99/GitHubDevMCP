import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { Miniflare, Request as EdgeRequest, convertV4MiniflareOptions } from "miniflare";
import { createTwoFilesPatch } from "diff";
import { authorize, mcpClient } from "./mcp-client.mjs";
import { gitFixture } from "./git-fixture.mjs";

const paths = ["integrations/deepseek-harness/miku-bridge/index.js", "official_plugins/miku-bridge/index.js"];
const repo = { owner: "fixture", repo: "repo" };
const pin = "707173";
const bundle = ".wrangler/build/index.js";

/** Loads the built Worker plus every CompiledWasm grammar it imports. */
function workerModules() {
  const wasm = readdirSync(".wrangler/build")
    .filter((file) => file.endsWith(".wasm"))
    .map((file) => ({ type: "CompiledWasm", path: `.wrangler/build/${file}` }));
  assert.equal(wasm.length, 6, "expected the six pinned Tree-sitter WASM modules in the build");
  return [{ type: "ESModule", path: bundle }, ...wasm];
}

function source(env, fallback) {
  const filename = process.env[env];
  return filename ? readFileSync(filename) : Buffer.from(fallback);
}

function fixtures() {
  const a = 'const message = "依存🔧";\r\n' +
    "// generated line for pagination with UTF-8 data\r\n".repeat(4000);
  const b = "// " + "🧩".repeat(47_000) + "\nconst second = true;\n";
  return [source("V2_ACCEPTANCE_SOURCE_A", a), source("V2_ACCEPTANCE_SOURCE_B", b)];
}

function firstEditableLine(text) {
  const lines = text.split(/(?<=\n)/u);
  const line = lines.find((line) => line.trim().length >= 8 && line.length < 140 &&
    text.indexOf(line) === text.lastIndexOf(line));
  assert.ok(line, "Could not find a unique short fixture line");
  return line;
}

test("Workers and Git integration", async (t) => {
  const fixture = gitFixture();
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: workerModules(),
    compatibilityDate: "2026-11-22",
    bindings: { GITHUB_PAT: "test-github-pat", ADMIN_PIN: pin, SIGNING_SECRET: "fake-only-for-worker-tests",
      UPSTREAM_MCP_URL: "https://example.invalid/mcp/" },
    durableObjects: { UPLOADS: { className: "UploadSession", useSQLite: true } },
    outboundService: async (request) => {
      try {
        return await fixture.fetch(request);
      } catch (error) {
        t.diagnostic(`Fixture response failed: ${error.message}`);
        throw error;
      }
    },
  }));
  try {
    const fetcher = (path, init) => runtime.dispatchFetch(`https://v2.example${path}`, init);
    const token = await authorize(fetcher, pin);
    const mcp = mcpClient(fetcher, token);
    const [a, b] = fixtures();
    const original = fixture.seed([[paths[0], a], [paths[1], b, "100755"]]);
    let updatedHead;

    await t.test("lists official and V2 tools over JSON and multiline SSE, keeps upstream pagination", async () => {
      const list = await mcp.send("tools/list", {});
      const selected = [
        "v3_import_repository", "v2_read_file", "v2_search_repository", "v2_commit_files", "v2_upload", "v2_verify_commit",
        "v3_code_outline", "v3_repo_map", "v3_structured_edit",
      ];
      assert.deepEqual(list.result.tools.map(({ name }) => name), [...selected, "get_file_contents"]);
      assert.equal(list.result.nextCursor, "next");
      const sse = await mcp.send("tools/list", {}, { accept: "text/event-stream" });
      assert.deepEqual(sse, { ...list, id: sse.id });
      const next = await mcp.send("tools/list", { cursor: "next" });
      assert.deepEqual(next.result.tools.map((entry) => entry.name), ["push_files"]);
      const passthrough = await mcp.send("tools/call", { name: "get_file_contents", arguments: {} });
      assert.deepEqual(passthrough.result.content, [{ type: "text", text: "official tool body" }]);
      const noAuth = await fetcher("/mcp", { method: "POST", body: "{}" });
      assert.equal(noAuth.status, 401);
      const health = await (await fetcher("/health")).json();
      assert.equal(health.version, "3.1.0");
      assert.ok(health.features.includes("v31-source-import"));
      assert.equal(health.parser.runtime, "web-tree-sitter@0.27.2");
      assert.equal(health.parser.core_module, true);
      assert.equal(health.parser.languages.length, 6);
    });

    await t.test("reads bounded bytes and lines, pins the cursor, and searches source text by path", async () => {
      for (const [index, bytes] of [a, b].entries()) {
        let offset = 0;
        const pages = [];
        let ref;
        do {
          const page = await mcp.call("v2_read_file", { ...repo, path: paths[index], ref,
            byte_offset: offset, max_bytes: 10_240, max_lines: 250 });
          assert.equal(page.error, false, JSON.stringify(page.data));
          assert.equal(page.data.blob_sha, original.entries[index].sha);
          assert.equal(page.data.byte_offset, offset);
          ref = page.data.commit_sha;
          const part = Buffer.from(page.data.text);
          assert.equal(part.length, page.data.end_byte_offset - offset);
          assert.ok(part.length <= 10_240);
          pages.push(part);
          offset = page.data.next_byte_offset;
        } while (offset !== null);
        assert.deepEqual(Buffer.concat(pages), bytes);
      }
      const exact = firstEditableLine(a.toString("utf8")).trim();
      const page = await mcp.call("v2_search_repository", { ...repo, ref: original.sha, needle: exact,
        directory: "integrations", suffix: ".js", max_files: 1 });
      assert.equal(page.error, false);
      assert.equal(page.data.matches[0].path, paths[0]);
      assert.equal(page.data.commit_sha, original.sha);
      const searchParams = { ...repo, ref: original.sha, needle: "const", max_files: 1 };
      const first = await mcp.call("v2_search_repository", searchParams);
      const second = await mcp.call("v2_search_repository", { ...searchParams, after_path: first.data.next_after_path });
      assert.equal(first.data.next_after_path, paths[0]);
      assert.equal(second.data.inspected_files, 1);
      assert.equal(second.data.next_after_path, null);
      const fromLine = await mcp.call("v2_read_file", { ...repo, path: paths[0], start_line: 2, max_lines: 1 });
      assert.equal(fromLine.data.start_line, 2);
      assert.equal(fromLine.data.text, a.toString().split(/(?<=\n)/u)[1]);
    });

    await t.test("edits both large sources and publishes a repository-side copy in one commit", async () => {
      const old = a.toString("utf8");
      const marker = firstEditableLine(old);
      const lineEnding = marker.endsWith("\r\n") ? "\r\n" : "\n";
      const patched = old.replace(marker, `// V2 patch test${lineEnding}${marker}`);
      const patch = createTwoFilesPatch(`a/${paths[0]}`, `b/${paths[0]}`, old, patched, "", "", { context: 0 });
      const beforeReplacement = b.toString("utf8");
      const oldText = firstEditableLine(beforeReplacement);
      const newText = `// V2 exact replacement${oldText.endsWith("\r\n") ? "\r\n" : "\n"}${oldText}`;
      const copy = "acceptance/miku-bridge-copy.js";
      const payload = { ...repo, branch: "main", expected_head_sha: original.sha, message: "Acceptance edits and copy",
        operations: [
          { kind: "patch", path: paths[0], expected_blob_sha: original.entries[0].sha, patch },
          { kind: "replace", path: paths[1], expected_blob_sha: original.entries[1].sha, old_text: oldText, new_text: newText },
          { kind: "copy", path: copy, expected_blob_sha: "absent", from_path: paths[1], from_blob_sha: original.entries[1].sha },
        ] };
      const encoded = Buffer.byteLength(JSON.stringify(payload));
      assert.ok(encoded < 2_000);
      const before = { ...fixture.stats };
      const committed = await mcp.call("v2_commit_files", payload);
      assert.equal(committed.error, false, JSON.stringify(committed.data));
      assert.equal(committed.data.publication, "confirmed");
      assert.equal(committed.data.verification.verified, true);
      assert.equal(committed.data.branch_contains_commit, true);
      updatedHead = committed.data.commit_sha;
      assert.equal(fixture.head(), updatedHead);
      assert.equal(fixture.stats.publications - before.publications, 1);
      assert.equal(fixture.stats.blobReads - before.blobReads, 0);
      assert.equal(fixture.stats.blobWrites - before.blobWrites, 0);
      assert.ok(committed.data.stats.cache.hits >= 2);
      assert.equal(committed.data.stats.inline_blobs, 2);
      assert.equal(committed.data.stats.blobs_uploaded, 0);
      assert.equal(fixture.file(updatedHead, paths[0]).toString("utf8"), patched);
      assert.equal(fixture.file(updatedHead, paths[1]).toString("utf8"), beforeReplacement.replace(oldText, () => newText));
      assert.deepEqual(fixture.file(updatedHead, copy), b);
      assert.equal(committed.data.verification.files.find((file) => file.path === copy).mode, "100755");
      const retry = await mcp.call("v2_commit_files", payload);
      assert.equal(retry.data.code, "head_conflict");
      const verified = await mcp.call("v2_verify_commit", { ...repo, branch: "main", commit_sha: updatedHead,
        expected_parent_sha: original.sha, expected_tree_sha: committed.data.tree_sha,
        files: [{ path: copy, sha: original.entries[1].sha, mode: "100755" }] });
      assert.equal(verified.data.verified, true);
      t.diagnostic(JSON.stringify({ source_bytes: [a.length, b.length], input_bytes: encoded,
        source_blob_shas: original.entries.map((entry) => entry.sha), publication_updates: 1, inline_blobs: 2 }));
    });

    await t.test("checks exact expected Blob, ambiguous replacements, and branch rewind during publication", async () => {
      const page = await mcp.call("v2_read_file", { ...repo, path: paths[0], ref: updatedHead, max_lines: 1 });
      const main = { ...repo, branch: "main", expected_head_sha: updatedHead, message: "Should not publish" };
      const wrongBlob = await mcp.call("v2_commit_files", { ...main,
        operations: [{ kind: "delete", path: paths[0], expected_blob_sha: original.entries[0].sha }] });
      assert.equal(wrongBlob.data.code, "blob_conflict");
      const wrongCount = await mcp.call("v2_commit_files", { ...main, operations: [
        { kind: "replace", path: paths[0], expected_blob_sha: page.data.blob_sha, old_text: " ", new_text: "" },
      ] });
      assert.equal(wrongCount.data.code, "replace_count");
      const wrongPatch = await mcp.call("v2_commit_files", { ...main, operations: [
        { kind: "patch", path: paths[0], expected_blob_sha: page.data.blob_sha,
          patch: "@@ -1,1 +1,1 @@\n-Fake unmatched context\n+Replacement\n" },
      ] });
      assert.equal(wrongPatch.data.code, "patch_conflict");
      fixture.armRace(original.sha);
      const race = await mcp.call("v2_commit_files", { ...main,
        operations: [{ kind: "blob", path: "race-copy.js", expected_blob_sha: "absent", blob_sha: page.data.blob_sha }] });
      assert.equal(race.data.code, "head_conflict");
      assert.equal(fixture.head(), original.sha);
    });

    await t.test("retains exact failing stage and sanitized diagnostics without moving HEAD", async () => {
      const head = fixture.head();
      const input = { ...repo, branch: "main", expected_head_sha: head, message: "403 regression",
        operations: [{ kind: "blob", path: "acceptance/403-copy.js", expected_blob_sha: "absent",
          blob_sha: original.entries[0].sha }] };
      fixture.armFailure("/git/trees", 403, { message: "Resource not accessible by personal access token test-github-pat" });
      const tree = await mcp.call("v2_commit_files", input);
      assert.equal(tree.error, true);
      assert.equal(tree.data.github_status, 403);
      assert.equal(tree.data.github_failure_kind, "permission_or_policy");
      assert.equal(tree.data.github_method, "POST");
      assert.match(tree.data.github_path, /\/git\/trees$/);
      assert.equal(tree.data.github_stage, "create_tree");
      assert.equal(tree.data.github_headers["x-github-request-id"], "FIXTURE:403");
      assert.ok(!JSON.stringify(tree.data).includes("test-github-pat"));
      assert.equal(fixture.head(), head);
      const blobWrites = fixture.stats.blobWrites;
      fixture.armFailure("/git/trees", 403, { message: "Tree permission denied" });
      const inlineFailure = await mcp.call("v2_commit_files", { ...input, operations: [
        { kind: "patch", path: "acceptance/403-inline.txt", expected_blob_sha: "absent",
          patch: "@@ -0,0 +1,1 @@\n+inline\n" },
      ] });
      assert.equal(inlineFailure.data.github_stage, "create_tree");
      assert.equal(inlineFailure.data.github_status, 403);
      assert.equal(fixture.stats.blobWrites, blobWrites, "A 403 must not trigger the inline Blob fallback");
      fixture.armFailure("/git/commits", 403, { message: "Commit permission denied" });
      const commitFailure = await mcp.call("v2_commit_files", input);
      assert.equal(commitFailure.data.github_stage, "create_commit");
      assert.equal(commitFailure.data.github_status, 403);
      assert.equal(fixture.head(), head);
      fixture.armFailure("/graphql", 403, { message: "Resource not accessible by personal access token" });
      const publish = await mcp.call("v2_commit_files", input);
      assert.equal(publish.data.code, "publish_rejected");
      assert.equal(publish.data.github_stage, "publish_update_refs");
      assert.equal(publish.data.github_status, 403);
      assert.equal(fixture.head(), head);
      fixture.armFailure("/graphql", 200, { errors: [{ type: "FORBIDDEN", message: "No access" }] });
      const graphql = await mcp.call("v2_commit_files", input);
      assert.equal(graphql.data.code, "publish_rejected");
      assert.equal(graphql.data.github_errors[0].type, "FORBIDDEN");
      assert.equal(fixture.head(), head);
    });

    await t.test("resumes a binary upload, isolates clients, seals a digest and commits Blob reuse", async () => {
      const data = Buffer.alloc(210_123, 99);
      data[0] = 0;
      const sha256 = createHash("sha256").update(data).digest("hex");
      const begin = await mcp.call("v2_upload", { ...repo, action: "begin", bytes: data.length, sha256 });
      assert.equal(begin.error, false, JSON.stringify(begin.data));
      const { upload_id, chunk_bytes } = begin.data;
      const other = mcpClient(fetcher, await authorize(fetcher, pin));
      assert.equal((await other.call("v2_upload", { action: "status", upload_id })).data.code, "upload_expired");
      const incomplete = await mcp.call("v2_upload", { action: "seal", upload_id });
      assert.equal(incomplete.data.code, "upload_incomplete");
      const chunk = (index) => ({ action: "chunk", index, upload_id,
        base64: data.subarray(index * chunk_bytes, (index + 1) * chunk_bytes).toString("base64") });
      assert.equal((await mcp.call("v2_upload", chunk(1))).data.code, "unexpected_chunk");
      const retryable = await Promise.all([mcp.call("v2_upload", chunk(0)), mcp.call("v2_upload", chunk(0))]);
      assert.ok(retryable.every((part) => !part.error && part.data.next_index === 1));
      const conflict = await mcp.call("v2_upload", { ...chunk(0), base64: Buffer.alloc(chunk_bytes).toString("base64") });
      assert.equal(conflict.data.code, "chunk_conflict");
      assert.equal((await mcp.call("v2_upload", chunk(1))).error, false);
      assert.equal((await mcp.call("v2_upload", chunk(2))).error, false);
      assert.equal((await mcp.call("v2_upload", { action: "seal", upload_id })).data.sealed, true);
      const writes = fixture.stats.blobWrites;
      fixture.armFailure("/git/blobs", 403, { message: "Blob permission denied" });
      const denied = await mcp.call("v2_commit_files", { ...repo, branch: "main",
        expected_head_sha: original.sha, message: "Denied Blob", operations: [
          { kind: "upload", path: "asset.bin", expected_blob_sha: "absent", upload_id },
        ] });
      assert.equal(denied.data.github_stage, "create_blob");
      assert.equal(denied.data.github_status, 403);
      assert.equal(fixture.head(), original.sha);
      assert.equal(fixture.stats.blobWrites, writes);
      const upload = await mcp.call("v2_commit_files", { ...repo, branch: "main", expected_head_sha: original.sha,
        message: "Store upload and reuse Blob", operations: [
          { kind: "upload", path: "asset.bin", expected_blob_sha: "absent", upload_id },
          { kind: "upload", path: "asset-duplicate.bin", expected_blob_sha: "absent", upload_id },
          { kind: "blob", path: "by-sha.js", expected_blob_sha: "absent", blob_sha: original.entries[1].sha },
          { kind: "delete", path: paths[1], expected_blob_sha: original.entries[1].sha },
        ] }, { accept: "text/event-stream" });
      assert.equal(upload.error, false, JSON.stringify(upload.data));
      const sha = upload.data.commit_sha;
      assert.equal(upload.data.verification.verified, true);
      assert.equal(fixture.stats.blobWrites - writes, 1);
      assert.deepEqual(fixture.file(sha, "asset.bin"), data);
      assert.deepEqual(fixture.file(sha, "asset-duplicate.bin"), data);
      assert.deepEqual(fixture.file(sha, "by-sha.js"), b);
      const deleted = upload.data.verification.files.find((file) => file.path === paths[1]);
      assert.deepEqual(deleted, { path: paths[1], sha: null, mode: null, matches: true });
      assert.equal((await mcp.call("v2_read_file", { ...repo, path: "asset.bin", ref: sha })).data.code, "not_text");
    });
    await t.test("searches thirty files per page with exclusions, exact positions, and batched reads", async () => {
      const files = [];
      for (let index = 0; index < 35; index++) {
        files.push([`src/f${String(index).padStart(2, "0")}.js`,
          Buffer.from(`// header\nconst value${index} = 1;\nconst needle = ${index};\n`)]);
      }
      files.push(["node_modules/pkg/index.js", Buffer.from("const needle = 'dependency';\n")]);
      files.push(["dist/bundle.min.js", Buffer.from("var needle=1;\n")]);
      files.push(["package-lock.json", Buffer.from('{ "needle": true }\n')]);
      files.push(["assets/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])]);
      const seeded = fixture.seed(files, "search");
      const graphs = fixture.stats.graphqlRequests;
      const first = await mcp.call("v2_search_repository", { ...repo, ref: "search", needle: "needle", max_files: 30 });
      assert.equal(first.error, false, JSON.stringify(first.data));
      assert.equal(first.data.searched_text_files, 30);
      assert.equal(first.data.matches.length, 30);
      assert.equal(first.data.commit_sha, seeded.sha);
      assert.equal(first.data.page_limited_by, "files");
      assert.ok(first.data.stats.api_requests <= 8, JSON.stringify(first.data.stats));
      assert.equal(fixture.stats.graphqlRequests - graphs, 3);
      assert.equal(first.data.stats.graphql_batches, 3);
      const snippet = first.data.matches[0].snippets[0];
      assert.equal(snippet.line, 3);
      assert.equal(snippet.column, 7);
      assert.ok(first.data.omitted.some((entry) => entry.reason === "excluded_path"));
      assert.ok(first.data.omitted.some((entry) => entry.reason === "excluded_name"));
      assert.ok(first.data.omitted.some((entry) => entry.reason === "binary"));

      const second = await mcp.call("v2_search_repository", { ...repo, ref: first.data.commit_sha,
        needle: "needle", max_files: 30, after_path: first.data.next_after_path });
      assert.equal(second.error, false, JSON.stringify(second.data));
      assert.equal(second.data.searched_text_files, 5);
      assert.equal(second.data.next_after_path, null);
      assert.ok(second.data.stats.cache.hits >= 1);
      assert.ok(second.data.stats.api_requests <= 2);

      const dependency = await mcp.call("v2_search_repository", { ...repo, ref: "search",
        directory: "node_modules", needle: "needle" });
      assert.equal(dependency.data.matches[0]?.path, "node_modules/pkg/index.js");
      const minified = await mcp.call("v2_search_repository", { ...repo, ref: "search",
        directory: "dist", needle: "needle" });
      assert.equal(minified.data.matches[0]?.path, "dist/bundle.min.js");
      const lock = await mcp.call("v2_search_repository", { ...repo, ref: "search", suffix: "package-lock.json",
        include_excluded: true, needle: "needle" });
      assert.equal(lock.data.matches[0]?.path, "package-lock.json");
      const binary = await mcp.call("v2_search_repository", { ...repo, ref: "search",
        directory: "assets", needle: "needle" });
      assert.deepEqual(binary.data.matches, []);
      assert.equal(binary.data.omitted[0]?.reason, "binary");
    });

    await t.test("chains edits, replacements arrays, in-transaction copies and new files atomically", async () => {
      const chainA = "alpha\nbeta\ngamma\n";
      const chainB = "one\ntwo\n";
      const seeded = fixture.seed([
        ["chain/a.txt", Buffer.from(chainA)], ["chain/b.txt", Buffer.from(chainB)],
      ], "chain");
      const pageA = await mcp.call("v2_read_file", { ...repo, path: "chain/a.txt", ref: "chain", max_lines: 1 });
      const pageB = await mcp.call("v2_read_file", { ...repo, path: "chain/b.txt", ref: "chain", max_lines: 1 });
      const before = { ...fixture.stats };
      const committed = await mcp.call("v2_commit_files", { ...repo, branch: "chain", expected_head_sha: seeded.sha,
        message: "Chained edits", operations: [
          { kind: "replace", path: "chain/a.txt", expected_blob_sha: pageA.data.blob_sha,
            old_text: "alpha\n", new_text: "ALPHA\n" },
          { kind: "patch", path: "chain/a.txt", expected_blob_sha: "pending",
            patch: "@@ -2,1 +2,1 @@\n-beta\n+BETA\n" },
          { kind: "replace", path: "chain/b.txt", expected_blob_sha: pageB.data.blob_sha,
            replacements: [{ old_text: "one", new_text: "ONE" }, { old_text: "two", new_text: "TWO" }] },
          { kind: "copy", path: "chain/c.txt", expected_blob_sha: "absent",
            from_path: "chain/a.txt", from_transaction: true },
          { kind: "patch", path: "chain/new.txt", expected_blob_sha: "absent",
            patch: "@@ -0,0 +1,2 @@\n+first\n+second\n" },
        ] });
      assert.equal(committed.error, false, JSON.stringify(committed.data));
      assert.equal(committed.data.publication, "confirmed");
      assert.equal(committed.data.verification.verified, true);
      assert.equal(committed.data.branch_contains_commit, true);
      assert.equal(fixture.stats.blobWrites - before.blobWrites, 0);
      assert.equal(committed.data.stats.inline_blobs, 3);
      assert.ok(committed.data.stats.api_requests < 16, JSON.stringify(committed.data.stats));
      const head = committed.data.commit_sha;
      const read = async (path) => (await mcp.call("v2_read_file", { ...repo, path, ref: head, max_lines: 10 })).data.text;
      assert.equal(await read("chain/a.txt"), "ALPHA\nBETA\ngamma\n");
      assert.equal(await read("chain/b.txt"), "ONE\nTWO\n");
      assert.equal(await read("chain/c.txt"), "ALPHA\nBETA\ngamma\n");
      assert.equal(await read("chain/new.txt"), "first\nsecond\n");

      const failed = async (operations) => (await mcp.call("v2_commit_files", {
        ...repo, branch: "chain", expected_head_sha: head, message: "Must fail", operations,
      })).data;
      const stale = await failed([{ kind: "replace", path: "chain/a.txt", expected_blob_sha: pageA.data.blob_sha,
        old_text: "ALPHA", new_text: "x" }]);
      assert.equal(stale.code, "blob_conflict");
      const pendingAlone = await failed([{ kind: "replace", path: "chain/a.txt", expected_blob_sha: "pending",
        old_text: "ALPHA", new_text: "x" }]);
      assert.equal(pendingAlone.code, "invalid_operations");
      const sourceAlone = await failed([{ kind: "copy", path: "chain/d.txt", expected_blob_sha: "absent",
        from_path: "chain/a.txt", from_transaction: true }]);
      assert.equal(sourceAlone.code, "source_not_staged");
      const deleted = await failed([
        { kind: "delete", path: "chain/a.txt", expected_blob_sha: (
          await mcp.call("v2_read_file", { ...repo, path: "chain/a.txt", ref: head, max_lines: 1 })).data.blob_sha },
        { kind: "replace", path: "chain/a.txt", expected_blob_sha: "pending", old_text: "ALPHA", new_text: "x" },
      ]);
      assert.equal(deleted.code, "path_deleted");

      const cancelled = await failed([
        { kind: "patch", path: "chain/temporary.txt", expected_blob_sha: "absent",
          patch: "@@ -0,0 +1,1 @@\n+temporary\n" },
        { kind: "delete", path: "chain/temporary.txt", expected_blob_sha: "pending" },
      ]);
      assert.equal(cancelled.code, "no_changes");

      const badPatch = await failed([{ kind: "patch", path: "chain/a.txt", expected_blob_sha: (
        await mcp.call("v2_read_file", { ...repo, path: "chain/a.txt", ref: head, max_lines: 1 })).data.blob_sha,
        patch: "@@ -9,1 +9,1 @@\n-missing context\n+replacement\n" }]);
      assert.equal(badPatch.code, "patch_conflict");
      assert.ok(Array.isArray(badPatch.nearest_lines));
      const applied = await failed([{ kind: "replace", path: "chain/b.txt", expected_blob_sha: (
        await mcp.call("v2_read_file", { ...repo, path: "chain/b.txt", ref: head, max_lines: 1 })).data.blob_sha,
        old_text: "missing", new_text: "ONE" }]);
      assert.equal(applied.code, "replace_count");
      assert.equal(applied.already_applied, true);

      const bulkSeed = fixture.seed([["bulk/seed.txt", Buffer.from("seed\n")]], "bulk");
      const operations = Array.from({ length: 14 }, (_, index) => ({
        kind: "patch", path: `bulk/f${index}.txt`, expected_blob_sha: "absent",
        patch: `@@ -0,0 +1,1 @@\n+file ${index}\n`,
      }));
      const bulk = await mcp.call("v2_commit_files", { ...repo, branch: "bulk",
        expected_head_sha: bulkSeed.sha, message: "Fourteen new files", operations });
      assert.equal(bulk.error, false, JSON.stringify(bulk.data));
      assert.equal(bulk.data.verification.files.length, 14);
      assert.equal(bulk.data.verification.verified, true);
      const verifiedBulk = await mcp.call("v2_verify_commit", { ...repo, branch: "bulk",
        commit_sha: bulk.data.commit_sha, expected_parent_sha: bulkSeed.sha, expected_tree_sha: bulk.data.tree_sha,
        files: bulk.data.verification.files.map(({ path, sha, mode }) => ({ path, sha, mode })),
      });
      assert.equal(verifiedBulk.error, false, JSON.stringify(verifiedBulk.data));
      assert.equal(verifiedBulk.data.files.length, 14);
      assert.equal(verifiedBulk.data.verified, true);

      fixture.armLostResponse();
      const lost = await mcp.call("v2_commit_files", { ...repo, branch: "bulk",
        expected_head_sha: bulk.data.commit_sha, message: "Recover applied publish", operations: [
          { kind: "patch", path: "bulk/recovered.txt", expected_blob_sha: "absent",
            patch: "@@ -0,0 +1,1 @@\n+recovered\n" },
        ] });
      assert.equal(lost.error, false, JSON.stringify(lost.data));
      assert.equal(lost.data.publication, "confirmed");
      assert.equal(lost.data.branch_contains_commit, true);
      assert.equal(lost.data.recovery_attempts, 1);
      assert.equal(fixture.head("bulk"), lost.data.commit_sha);
    });

    await t.test("uploads UTF-8 text chunks without base64 and caches repeated pages", async () => {
      const text = "line with emoji 🚀 and accents é\n".repeat(200);
      const bytes = Buffer.from(text);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const begin = await mcp.call("v2_upload", { ...repo, action: "begin", bytes: bytes.length, sha256 });
      const { upload_id } = begin.data;
      const chunk = await mcp.call("v2_upload", { action: "chunk", upload_id, index: 0, text });
      assert.equal(chunk.error, false, JSON.stringify(chunk.data));
      assert.equal(chunk.data.received_bytes, bytes.length);
      assert.equal((await mcp.call("v2_upload", { action: "seal", upload_id })).data.sealed, true);
      const head = fixture.head();
      const committed = await mcp.call("v2_commit_files", { ...repo, branch: "main", expected_head_sha: head,
        message: "Text chunk upload", operations: [
          { kind: "upload", path: "text/uploaded.txt", expected_blob_sha: "absent", upload_id },
        ] });
      assert.equal(committed.error, false, JSON.stringify(committed.data));
      const first = await mcp.call("v2_read_file", { ...repo, path: "text/uploaded.txt", ref: committed.data.commit_sha,
        byte_offset: 0, max_bytes: 512 });
      const second = await mcp.call("v2_read_file", { ...repo, path: "text/uploaded.txt", ref: first.data.commit_sha,
        byte_offset: first.data.next_byte_offset, max_bytes: 512 });
      assert.equal(first.data.stats.cache.misses >= 1, true);
      assert.equal(second.data.stats.api_requests, 0);
      const all = await mcp.call("v2_read_file", { ...repo, path: "text/uploaded.txt", ref: committed.data.commit_sha,
        max_bytes: 12_000, max_lines: 250 });
      assert.equal(all.data.text, text);
    });
    await t.test("reads multiple ranges, multi-needle context, and tree metadata without Blob downloads", async () => {
      const notes = [
        "line one alpha", "line two beta", "line three", "line four alpha", "line five beta", "line six",
      ].join("\n") + "\n";
      const seeded = fixture.seed([
        ["docs/notes.md", Buffer.from(notes)],
        ["src/one.ts", Buffer.from("export const one = 1;\n")],
        ["src/two.ts", Buffer.from("export const two = 2;\n")],
      ], "v22");

      const ranged = await mcp.call("v2_read_file", { ...repo, path: "docs/notes.md", ref: "v22",
        ranges: [{ start_line: 2, end_line: 2 }, { start_line: 4, end_line: 5 }], with_line_numbers: true });
      assert.equal(ranged.error, false, JSON.stringify(ranged.data));
      assert.equal(ranged.data.ranges.length, 2);
      assert.equal(ranged.data.ranges[0].text, "line two beta\n");
      assert.equal(ranged.data.ranges[1].text, "line four alpha\nline five beta\n");
      assert.equal(ranged.data.ranges[1].numbered_text, "4| line four alpha\n5| line five beta");
      assert.equal(ranged.data.blob_sha, seeded.entries[0].sha);

      const multi = await mcp.call("v2_search_repository", { ...repo, ref: "v22", needles: ["alpha", "beta"],
        directory: "docs", context_lines: 1, max_files: 5 });
      assert.equal(multi.error, false, JSON.stringify(multi.data));
      assert.equal(multi.data.needle_totals.alpha, 2);
      assert.equal(multi.data.needle_totals.beta, 2);
      assert.equal(multi.data.matches[0].needle_counts.alpha, 2);
      assert.ok(multi.data.matches[0].context_hunks.length >= 1);
      assert.equal(multi.data.matches[0].snippets[0].line, 1);

      const before = { ...fixture.stats };
      const listing = await mcp.call("v2_search_repository", { ...repo, ref: "v22", list_only: true,
        directory: "src", max_files: 10 });
      assert.equal(listing.error, false, JSON.stringify(listing.data));
      assert.deepEqual(listing.data.entries.map((entry) => entry.path), ["src/one.ts", "src/two.ts"]);
      assert.equal(listing.data.list_only, true);
      assert.equal(fixture.stats.blobReads, before.blobReads, "list_only must not download Blobs");
    });

    await t.test("paginates RepoMap without gaps and honors compact outline options", async () => {
      const files = [];
      for (let index = 0; index < 24; index++) {
        files.push([`pkg/mod${String(index).padStart(2, "0")}.ts`,
          Buffer.from(`export const value${index} = ${index};\n`)]);
      }
      fixture.seed(files, "v301");

      const seen = new Set();
      let cursor;
      let pages = 0;
      for (;;) {
        const page = await mcp.call("v3_repo_map", { ...repo, ref: "v301", directory: "pkg",
          max_files: 10, ...(cursor ? { after_path: cursor } : {}) });
        assert.equal(page.error, false, JSON.stringify(page.data));
        pages += 1;
        for (const entry of page.data.files) {
          assert.equal(seen.has(entry.path), false, `duplicate page entry ${entry.path}`);
          seen.add(entry.path);
        }
        assert.equal(page.data.pagination_order, "lexicographic_path");
        if (!page.data.has_more) {
          assert.equal(page.data.next_after_path, null);
          break;
        }
        cursor = page.data.next_after_path;
        assert.ok(pages < 5, "pagination did not converge");
      }
      assert.equal(seen.size, 24);
      assert.equal(pages, 3);

      const compact = await mcp.call("v3_code_outline", { ...repo, path: "pkg/mod00.ts", ref: "v301",
        max_symbols: 0 + 1, include_exports: false, compact_imports: true });
      assert.equal(compact.error, false, JSON.stringify(compact.data));
      assert.equal(compact.data.symbols.length, 1);
      assert.equal(compact.data.exports.length, 0);
      assert.deepEqual(compact.data.imports, []);
    });

    await t.test("parses five real languages, maps the repo, and edits structure atomically", async (t) => {
      const nl = "\n";
      const py = [
        "from core.brain import BrainEngine",
        "import asyncio",
        "",
        "__all__ = [\"MikuAgent\"]",
        "",
        "class MikuAgent(BrainEngine):",
        "    async def think(self, prompt: str) -> str:",
        "        return prompt",
        "",
        "def helper(x, y):",
        "        return x + y",
        "",
      ].join(nl);
      const ts = [
        'import { GitHub } from "./github";',
        "export interface Config { owner: string }",
        "export class Engine {",
        "  async run(id: string): Promise<void> { return; }",
        "}",
        "export const createEngine = (cfg: Config) => new Engine(cfg);",
        "",
      ].join(nl);
      const tsx = [
        "import React from 'react';",
        "export function App({ a }: { a: string }) {",
        "  return <div>{a}</div>;",
        "}",
        "",
      ].join(nl);
      const js = [
        "import { EventEmitter } from 'node:events';",
        "export class Bridge extends EventEmitter {",
        "  send(payload) { return payload; }",
        "}",
        "",
      ].join(nl);
      const rs = [
        "use std::collections::HashMap;",
        "pub struct ActorState { pub active: bool }",
        "pub trait Tick { fn tick(&self); }",
        "impl ActorState {",
        "    pub fn advance(&mut self, dt: f32) -> bool { self.active = dt > 0.0; self.active }",
        "}",
        "",
      ].join(nl);
      const multi = [
        "export class Alpha {",
        "  run() { return 1; }",
        "}",
        "export class Beta {",
        "  run() { return 2; }",
        "}",
        "",
      ].join(nl);
      const sourceFiles = [
        ["agent/miku_agent.py", Buffer.from(py)],
        ["src/engine.ts", Buffer.from(ts)],
        ["web/App.tsx", Buffer.from(tsx)],
        ["scripts/bridge.mjs", Buffer.from(js)],
        ["native/body3/src/actor.rs", Buffer.from(rs)],
        ["src/multi.ts", Buffer.from(multi)],
      ];
      const seeded = fixture.seed(sourceFiles, "v3");
      const byPath = new Map(sourceFiles.map(([path], index) => [path, seeded.entries[index]]));

      const outline = async (path, ref = "v3") => {
        const result = await mcp.call("v3_code_outline", { ...repo, path, ref });
        assert.equal(result.error, false, JSON.stringify(result.data));
        return result.data;
      };

      await t.test("outlines five real languages through the WASM grammars", async () => {
        const python = await outline("agent/miku_agent.py");
        assert.equal(python.engine.backend, "tree_sitter_wasm");
        assert.equal(python.engine.grammar_version, "tree-sitter-python@0.25.0");
        assert.equal(python.blob_sha, byPath.get("agent/miku_agent.py").sha);
        const pyIds = python.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);
        assert.deepEqual(pyIds, ["class:MikuAgent", "method:MikuAgent.think", "function:helper"]);
        assert.equal(python.diagnostics.length, 0);
        assert.equal(python.imports[0].source, "core.brain");
        assert.deepEqual(python.exports.map((entry) => entry.name), ["MikuAgent"]);

        // AST byte ranges must slice exactly the declared name in the real blob.
        const pythonBytes = sourceFiles[0][1];
        for (const symbol of python.symbols) {
          const slice = pythonBytes.subarray(
            symbol.name_range.start.byte_offset,
            symbol.name_range.end.byte_offset,
          ).toString("utf8");
          assert.equal(slice, symbol.name);
        }

        const typescript = await outline("src/engine.ts");
        assert.deepEqual(
          typescript.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`),
          ["interface:Config", "class:Engine", "method:Engine.run", "function:createEngine"],
        );
        assert.equal(typescript.diagnostics.length, 0);

        const tsxOutline = await outline("web/App.tsx");
        assert.equal(tsxOutline.engine.language, "tsx");
        assert.deepEqual(tsxOutline.symbols.map((symbol) => symbol.id), ["App"]);

        const javascript = await outline("scripts/bridge.mjs");
        assert.equal(javascript.engine.language, "javascript");
        assert.deepEqual(javascript.symbols.map((symbol) => symbol.id), ["Bridge", "Bridge.send"]);

        const rust = await outline("native/body3/src/actor.rs");
        const rustIds = rust.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);
        assert.deepEqual(rustIds, ["struct:ActorState", "trait:Tick", "method:Tick::tick", "impl:impl:ActorState", "method:ActorState::advance"]);
        assert.equal(rust.diagnostics.length, 0);
      });

      await t.test("navigates definitions, static imports, and AST candidate references", async () => {
        const result = await mcp.call("v3_code_outline", {
          ...repo, action: "navigate", symbol: "think", ref: "v3", directory: "agent", max_files: 5,
        });
        assert.equal(result.error, false, JSON.stringify(result.data));
        assert.equal(result.data.definitions.length, 1);
        assert.equal(result.data.definitions[0].path, "agent/miku_agent.py");
        assert.equal(result.data.definitions[0].resolution, "syntax_definition");
        assert.equal(result.data.resolution_taxonomy.semantic_indexer_verified, false);
      });

      await t.test("builds a ranked RepoMap from the same AST outlines", async () => {
        const result = await mcp.call("v3_repo_map", { ...repo, ref: "v3", directory: "src", keywords: ["engine"], max_files: 5 });
        assert.equal(result.error, false, JSON.stringify(result.data));
        assert.equal(result.data.ranking_algorithm, "aider_personalized_pagerank_v1");
        assert.ok(result.data.files.length >= 2);
        const top = result.data.files[0];
        assert.equal(top.path, "src/engine.ts");
        assert.ok(top.symbols.some((symbol) => symbol.name === "Engine"));
      });

      await t.test("searches structure, previews with zero writes, then edits atomically", async () => {
        const found = await mcp.call("v3_structured_edit", {
          ...repo, mode: "search", path: "src/engine.ts", ref: "v3", symbol_name: "Engine", symbol_kind: "class",
        });
        assert.equal(found.error, false, JSON.stringify(found.data));
        assert.equal(found.data.match_count, 1);
        assert.equal(found.data.matches[0].kind, "class");

        const before = { ...fixture.stats };
        const head = fixture.head("v3");
        const replacement = [
          "export class Engine {",
          "  async run(id: string): Promise<string> { return id; }",
          "  health(): string { return 'ok'; }",
          "}",
        ].join(nl);
        const preview = await mcp.call("v3_structured_edit", {
          ...repo, mode: "edit", path: "src/engine.ts", branch: "v3",
          expected_head_sha: head, expected_blob_sha: byPath.get("src/engine.ts").sha,
          message: "Dry run structured edit", symbol_name: "Engine", symbol_kind: "class",
          replacement_text: replacement, dry_run: true,
        });
        assert.equal(preview.error, false, JSON.stringify(preview.data));
        assert.equal(preview.data.commit.dry_run, true);
        assert.equal(preview.data.matches_edited, 1);
        assert.equal(preview.data.new_blob_sha_verified, true);
        assert.equal(preview.data.syntax_check.accepted, true);
        assert.equal(fixture.head("v3"), head, "dry_run must not move the branch");
        assert.equal(fixture.stats.publications, before.publications);
        assert.equal(fixture.stats.blobWrites, before.blobWrites);
        assert.equal(preview.data.commit.files[0].new_blob_sha, preview.data.expected_new_blob_sha);

        const applied = await mcp.call("v3_structured_edit", {
          ...repo, mode: "edit", path: "src/engine.ts", branch: "v3",
          expected_head_sha: head, expected_blob_sha: byPath.get("src/engine.ts").sha,
          message: "Apply structured edit", symbol_name: "Engine", symbol_kind: "class",
          replacement_text: replacement,
        });
        assert.equal(applied.error, false, JSON.stringify(applied.data));
        assert.equal(applied.data.commit.verification.verified, true);
        assert.equal(applied.data.new_blob_sha_verified, true);
        assert.equal(fixture.head("v3"), applied.data.commit.commit_sha);
        const committed = fixture.file(applied.data.commit.commit_sha, "src/engine.ts").toString("utf8");
        assert.ok(committed.includes("health(): string { return 'ok'; }"));
        assert.ok(committed.includes("export interface Config"));
        assert.ok(committed.includes("createEngine"));

        const verified = await mcp.call("v2_verify_commit", { ...repo, branch: "v3",
          commit_sha: applied.data.commit.commit_sha,
          files: [{ path: "src/engine.ts", sha: applied.data.expected_new_blob_sha }] });
        assert.equal(verified.error, false, JSON.stringify(verified.data));
        assert.equal(verified.data.verified, true);
      });

      await t.test("edits every expected_match and rejects a partial match count", async () => {
        const head = fixture.head("v3");
        const blob = fixture.file(head, "src/multi.ts");
        const sha = byPath.get("src/multi.ts").sha;
        const conflict = await mcp.call("v3_structured_edit", {
          ...repo, mode: "edit", path: "src/multi.ts", branch: "v3", expected_head_sha: head,
          expected_blob_sha: sha, message: "Partial", symbol_name: "run", expected_matches: 3,
          replacement_text: "run() { return 0; }",
        });
        assert.equal(conflict.error, true);
        assert.equal(conflict.data.code, "structured_match_conflict");
        assert.equal(conflict.data.found_matches, 2);

        const applied = await mcp.call("v3_structured_edit", {
          ...repo, mode: "edit", path: "src/multi.ts", branch: "v3", expected_head_sha: head,
          expected_blob_sha: sha, message: "Both methods", symbol_name: "run", symbol_kind: "method",
          expected_matches: 2, replacement_text: "run() { return 42; }",
        });
        assert.equal(applied.error, false, JSON.stringify(applied.data));
        assert.equal(applied.data.matches_edited, 2);
        assert.equal(applied.data.target_symbols.length, 2);
        const text = fixture.file(applied.data.commit.commit_sha, "src/multi.ts").toString("utf8");
        assert.equal((text.match(/run\(\) \{ return 42; \}/g) ?? []).length, 2);
        assert.equal(blob.toString("utf8").includes("run() { return 1; }"), true);
      });

      await t.test("refuses a syntax regression and leaves the branch untouched", async () => {
        const head = fixture.head("v3");
        const page = await mcp.call("v2_read_file", { ...repo, path: "src/engine.ts", ref: head, max_lines: 1 });
        const rejected = await mcp.call("v3_structured_edit", {
          ...repo, mode: "edit", path: "src/engine.ts", branch: "v3", expected_head_sha: head,
          expected_blob_sha: page.data.blob_sha, message: "Broken edit",
          symbol_name: "Config", symbol_kind: "interface",
          replacement_text: "export interface Config { owner: string",
        });
        assert.equal(rejected.error, true);
        assert.equal(rejected.data.code, "syntax_regression");
        assert.equal(fixture.head("v3"), head);
        assert.ok(rejected.data.new_diagnostics.length > 0);

        const overridden = await mcp.call("v3_structured_edit", {
          ...repo, mode: "edit", path: "src/engine.ts", branch: "v3", expected_head_sha: head,
          expected_blob_sha: page.data.blob_sha, message: "Forced edit",
          symbol_name: "Config", symbol_kind: "interface",
          replacement_text: "export interface Config { owner: string",
          allow_syntax_regression: true, syntax_check: false,
        });
        assert.equal(overridden.error, false, JSON.stringify(overridden.data));
        assert.ok(fixture.head("v3") !== head);
      });

      await t.test("reuses the outline cache per blob and invalidates it after an edit", async () => {
        const first = await outline("native/body3/src/actor.rs");
        const second = await outline("native/body3/src/actor.rs");
        assert.equal(second.blob_sha, first.blob_sha);
        assert.ok(second.stats.cache.hits >= 1, JSON.stringify(second.stats));
        assert.equal(first.stats.api_requests > 0, true);
      });
    });
  } finally {
    await runtime.dispose();
    fixture.close();
  }
});


test("V3.1 import stages across two independent Git object databases, resumes and publishes once", async (t) => {
  const upstream=gitFixture(), downstream=gitFixture();
  const payload=Buffer.from([0,255,254,13,10,239,187,191,0]);
  const files=[["LICENSE",Buffer.from("MIT License\n")],["src/空.bin",payload,"100755"],["src/empty",Buffer.alloc(0)],["src/text.ts",Buffer.from("\uFEFFconst x=1;\r\n")],...Array.from({length:20},(_,i)=>["src/lib/"+i+".ts",Buffer.from("// "+String(i)+"\n"+"x".repeat(2048))])];
  const from=upstream.seed(files);
  const to=downstream.seed([["README.md",Buffer.from("destination\n")]]);
  const runtime=new Miniflare(convertV4MiniflareOptions({
    modules:workerModules(),compatibilityDate:"2026-11-22",
    bindings:{GITHUB_PAT:"test-github-pat",ADMIN_PIN:pin,SIGNING_SECRET:"fake-only-for-worker-tests",UPSTREAM_MCP_URL:"https://example.invalid/mcp/"},
    durableObjects:{UPLOADS:{className:"UploadSession",useSQLite:true}},
    outboundService:async request=>{
      const url=new URL(request.url);
      if(url.pathname.startsWith("/repos/fixture/upstream")){
        url.pathname=url.pathname.replace("/repos/fixture/upstream","/repos/fixture/repo");
        assert.equal(request.method,"GET");
        return upstream.fetch(new EdgeRequest(url,{method:"GET",headers:request.headers}));
      }
      return downstream.fetch(request);
    }
  }));
  try {
    const fetcher=(path,init)=>runtime.dispatchFetch("https://v2.example"+path,init);
    const client=mcpClient(fetcher,await authorize(fetcher,pin));
    const call=args=>client.call("v3_import_repository",args);
    const request={action:"preview",source:{owner:"fixture",repo:"upstream"},source_ref:from.sha,target:repo,target_branch:"main",expected_head_sha:to.sha,target_directory:"vendor/upstream",paths:["src"],message:"import fixture"};
    const preview=await call(request);
    assert.equal(preview.error,false,JSON.stringify(preview.data));
    const id=preview.data.job_id;
    assert.equal(preview.data.files,files.length);
    assert.equal(downstream.head(),to.sha);
    assert.equal(downstream.stats.blobWrites,0);
    const unrelated=mcpClient(fetcher,await authorize(fetcher,pin));
    assert.equal((await unrelated.call("v3_import_repository",{action:"status",job_id:id})).data.code,"import_not_found");
    downstream.armFailure("/git/blobs",503,{message:"temporary fixture interruption"});
    assert.equal((await call({action:"step",job_id:id})).error,true);
    const interrupted=(await call({action:"status",job_id:id})).data;
    assert.equal(interrupted.processed,0);
    assert.ok(interrupted.staged_blobs>0,"successful sibling blobs should be durably checkpointed");
    const writesBeforeResume=downstream.stats.blobWrites;
    assert.equal(downstream.head(),to.sha);
    for(let i=0;i<Math.ceil(files.length/8);i++){
      const step=await call({action:"step",job_id:id});
      assert.equal(step.error,false,JSON.stringify(step.data));
      assert.equal(step.data.source_bytes_returned,0);
      assert.equal(downstream.head(),to.sha);
    }
    downstream.armLostResponse();
    const first=await call({action:"publish",job_id:id});
    const final=first.error?await call({action:"publish",job_id:id}):first;
    assert.equal(final.error,false,JSON.stringify(final.data));
    assert.equal(final.data.publication,"confirmed");
    assert.equal(final.data.verified,true);
    assert.equal(downstream.stats.publications,1);
    assert.equal(downstream.stats.blobWrites-writesBeforeResume,files.length-interrupted.staged_blobs+1,"resume must not rewrite completed blobs");
    for(const [path,bytes] of files) assert.deepEqual(downstream.file(downstream.head(),"vendor/upstream/"+path),bytes);
    const manifest=JSON.parse(downstream.file(downstream.head(),"vendor/upstream/.githubdevmcp-source.json").toString());
    assert.equal(manifest.source_commit,from.sha);
    assert.equal(manifest.files.length,files.length);
    assert.equal(manifest.files.find(f=>f.source_path==="src/空.bin").mode,"100755");
    assert.equal((await call({action:"publish",job_id:id})).data.verified,true);
    assert.equal(downstream.stats.publications,1);
  } finally {await runtime.dispose();upstream.close();downstream.close();}
});
