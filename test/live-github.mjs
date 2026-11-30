import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { authorize, mcpClient } from "./mcp-client.mjs";

export async function runLiveAcceptance({ repo, branch, initial, fetcher, pin }) {
  const client = mcpClient(fetcher, await authorize(fetcher, pin));
  const init = await client.send("initialize", {
    protocolVersion: "2025-03-26", capabilities: {},
    clientInfo: { name: "V2 acceptance", version: "2.0.0" },
  });
  assert.ok(init.result?.serverInfo, "Official GitHub initialize did not succeed");
  await client.notify("notifications/initialized");
  const list = await client.send("tools/list", {});
  const names = list.result?.tools?.map((tool) => tool.name) ?? [];
  assert.ok(names.includes("get_file_contents") && names.includes("v2_commit_files"));
  for (const name of ["v2_read_file", "v2_search_repository", "v2_upload", "v2_verify_commit"]) {
    assert.ok(names.includes(name), "Missing V2 tool: " + name);
  }

  const call = async (name, args) => {
    const { error, data } = await client.call(name, args);
    assert.equal(error, false, JSON.stringify(data));
    return data;
  };
  const stage = async (text) => {
    const bytes = Buffer.from(text);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { upload_id, chunk_bytes } = await call("v2_upload", { ...repo, action: "begin", bytes: bytes.length, sha256 });
    for (let offset = 0; offset < bytes.length; offset += chunk_bytes) {
      await call("v2_upload", { action: "chunk", upload_id, index: offset / chunk_bytes,
        base64: bytes.subarray(offset, offset + chunk_bytes).toString("base64") });
    }
    assert.equal((await call("v2_upload", { action: "seal", upload_id })).sealed, true);
    return upload_id;
  };

  const a = "const source = 'before';\n" + "// synthetic workerd GitHub acceptance file\n".repeat(4500);
  const b = "const config = 'before';\n" + "// generated companion acceptance bytes\n".repeat(4800);
  const pathA = "acceptance/v2/large-a.js";
  const pathB = "acceptance/v2/large-b.js";
  const copy = "acceptance/v2/copied-b.js";
  const staged = await call("v2_commit_files", { ...repo, branch, expected_head_sha: initial,
    message: "V2 acceptance: seed two synthetic large files", operations: [
      { kind: "upload", path: pathA, expected_blob_sha: "absent", upload_id: await stage(a) },
      { kind: "upload", path: pathB, expected_blob_sha: "absent", upload_id: await stage(b), mode: "100755" },
    ] });
  const pageA = await call("v2_read_file", { ...repo, path: pathA, ref: branch, max_lines: 1 });
  const pageB = await call("v2_read_file", { ...repo, path: pathB, ref: staged.commit_sha, max_lines: 1 });
  assert.equal(pageA.text, "const source = 'before';\n");
  assert.equal(pageB.text, "const config = 'before';\n");
  const search = await call("v2_search_repository", { ...repo, ref: staged.commit_sha, directory: "acceptance/v2",
    needle: "const config" });
  assert.equal(search.matches[0]?.path, pathB);
  const input = { ...repo, branch, expected_head_sha: staged.commit_sha, message: "V2 acceptance: patch, replace and copy",
    operations: [
      { kind: "patch", path: pathA, expected_blob_sha: pageA.blob_sha,
        patch: "@@ -1,1 +1,1 @@\n-const source = 'before';\n+const source = 'after';\n" },
      { kind: "replace", path: pathB, expected_blob_sha: pageB.blob_sha,
        old_text: "const config = 'before';", new_text: "const config = 'after';" },
      { kind: "copy", path: copy, expected_blob_sha: "absent", from_path: pathB, from_blob_sha: pageB.blob_sha },
    ] };
  const modified = await call("v2_commit_files", input);
  assert.equal(modified.publication, "confirmed");
  assert.equal(modified.verification.verified, true);
  assert.equal(modified.branch_contains_commit, true);
  assert.equal(modified.verification.files.find((file) => file.path === copy)?.sha, pageB.blob_sha);
  const verification = await call("v2_verify_commit", { ...repo, branch, commit_sha: modified.commit_sha,
    expected_parent_sha: staged.commit_sha, expected_tree_sha: modified.tree_sha,
    files: [{ path: copy, sha: pageB.blob_sha, mode: "100755" }] });
  assert.equal(verification.verified && verification.branch_contains_commit, true);
  assert.equal((await client.call("v2_commit_files", input)).data.code, "head_conflict");
  console.log(JSON.stringify({ repo: `${repo.owner}/${repo.repo}`, branch, upstream_tools: names.length - 5,
    bytes: [Buffer.byteLength(a), Buffer.byteLength(b)], input_bytes: Buffer.byteLength(JSON.stringify(input)),
    seed_sha: staged.commit_sha, verified_sha: modified.commit_sha, copy_blob_sha: pageB.blob_sha }));
}

export async function localGitHubRuntime(githubPat) {
  const pin = randomBytes(16).toString("hex");
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: ".wrangler/build/index.js", compatibilityDate: "2026-11-22",
    bindings: { GITHUB_PAT: githubPat, ADMIN_PIN: pin, SIGNING_SECRET: randomBytes(48).toString("hex") },
    durableObjects: { UPLOADS: { className: "UploadSession", useSQLite: true } },
  }));
  return { pin, fetcher: (path, init) => runtime.dispatchFetch(`https://v2.example${path}`, init),
    dispose: () => runtime.dispose() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [repository, branch, initial] = process.argv.slice(2);
  assert.match(repository ?? "", /^[\w.-]+\/[\w.-]+$/);
  assert.match(branch ?? "", /^acceptance\/.+/);
  assert.match(initial ?? "", /^[a-f0-9]{40}$/);
  const [owner, repo] = repository.split("/");
  const url = process.env.V2_TEST_URL;
  if (url) assert.equal(new URL(url).protocol, "https:");
  else assert.ok(process.env.V2_TEST_PAT, "Set V2_TEST_PAT for the local runtime.");
  const runtime = url ? undefined : await localGitHubRuntime(process.env.V2_TEST_PAT);
  try {
    const pin = runtime?.pin ?? process.env.V2_TEST_PIN;
    assert.ok(pin, "Set V2_TEST_PIN for the configured stage.");
    const fetcher = runtime?.fetcher ?? ((path, init) => fetch(new URL(path, url), init));
    await runLiveAcceptance({ repo: { owner, repo }, branch, initial, fetcher, pin });
  } finally {
    await runtime?.dispose();
  }
}
