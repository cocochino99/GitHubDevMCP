import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Response } from "miniflare";

export function gitFixture() {
  const dir = mkdtempSync(join(tmpdir(), "githubdevmcp-v2-test-"));
  const stats = { blobReads: 0, blobWrites: 0, publications: 0, graphqlRequests: 0, treeRequests: 0, metadataRequests: 0 };
  let beforePublish;
  let failure;
  let losePublicationResponse = false;
  function git(args, input, optional = false) {
    const cp = spawnSync("git", ["-C", dir, ...args], { input, maxBuffer: 24 * 1024 * 1024,
      env: { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid" } });
    if (cp.status !== 0) {
      if (optional) return undefined;
      throw new Error(`Git fixture command ${args[0]} failed (${cp.status})`);
    }
    return cp.stdout;
  }
  const line = (args, input, optional) => git(args, input, optional)?.toString("utf8").trim();
  git(["init", "--quiet", "--bare", "--initial-branch=main"]);
  const ref = (branch = "main") => `refs/heads/${branch}`;
  const resolve = (name) => line(["rev-parse", "--verify", name], undefined, true);
  const blob = (bytes) => line(["hash-object", "-w", "--stdin"], bytes);
  function tree(base, changes) {
    git(["read-tree", base ?? "--empty"]);
    const commands = changes.map(({ path, mode, sha }) =>
      `${sha ? mode : "0"} ${sha ?? "0".repeat(40)}\t${path}\x00`).join("");
    git(["update-index", "-z", "--index-info"], commands);
    return line(["write-tree"]);
  }
  function commit(treeSha, message, parents = []) {
    return line(["commit-tree", treeSha, ...parents.flatMap((sha) => ["-p", sha])], message);
  }
  function seed(files, branch = "main") {
    const entries = files.map(([path, bytes, mode = "100644"]) => ({ path, sha: blob(bytes), mode }));
    const sha = commit(tree(undefined, entries), "Fixture");
    git(["update-ref", ref(branch), sha]);
    return { sha, entries };
  }
  function respond(data, status = 200) {
    return Response.json(data, { status });
  }
  async function fetch(request) {
    const url = new URL(request.url);
    const path = decodeURIComponent(url.pathname);
    const method = request.method;
    if (url.host === "example.invalid") {
      const rpc = await request.json();
      const result = rpc.method === "tools/list" ?
        { tools: [{ name: "get_file_contents", inputSchema: { type: "object" } }], nextCursor: "next" } :
        { content: [{ type: "text", text: "official tool body" }] };
      if (rpc.method === "tools/list" && rpc.params?.cursor) result.tools[0].name = "push_files";
      const data = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
      if (request.headers.get("accept") === "text/event-stream") {
        const split = data.indexOf("\"result\"");
        return new Response(`id: upstream-event\r\ndata: ${data.slice(0, split)}\r\ndata: ${data.slice(split)}\r\n\r\n`,
          { headers: { "content-type": "text/event-stream", "mcp-session-id": "fixture-session" } });
      }
      return respond({ jsonrpc: "2.0", id: rpc.id, result });
    }
    if (url.host !== "api.github.com") return respond({}, 404);
    if (request.headers.get("authorization") !== "Bearer test-github-pat" && failure?.checkAuth) {
      return respond({ message: "Unexpected authorization scheme" }, 401);
    }
    if (failure && path.endsWith(failure.path) && method === "POST") {
      const selected = failure;
      failure = undefined;
      // Drain the rejected request body so Miniflare can reuse the connection.
      await request.arrayBuffer().catch(() => {});
      return Response.json(selected.body, { status: selected.status, headers: {
        "x-github-request-id": "FIXTURE:403", "x-accepted-github-permissions": "contents=write",
        "x-ratelimit-remaining": "42",
      } });
    }
    if (path === "/graphql" && method === "POST") {
      const body = await request.json();
      if (!body.variables?.input?.refUpdates) {
        stats.graphqlRequests++;
        const repository = {};
        const pattern = /b(\d+): object\(expression: ("(?:[^"\\]|\\.)*")\)/g;
        for (const match of String(body.query ?? "").matchAll(pattern)) {
          const expression = JSON.parse(match[2]);
          const separator = expression.indexOf(":");
          const commit = expression.slice(0, separator);
          const file = expression.slice(separator + 1);
          const resolved = resolve(`${commit}:${file}`);
          if (!resolved) {
            repository[`b${match[1]}`] = null;
            continue;
          }
          stats.blobReads++;
          const bytes = git(["cat-file", "blob", resolved]);
          const isBinary = bytes.includes(0);
          repository[`b${match[1]}`] = {
            oid: resolved, byteSize: bytes.length, isBinary,
            text: isBinary ? null : bytes.toString("utf8"),
          };
        }
        return respond({ data: { repository } });
      }
      const [update] = body.variables.input.refUpdates;
      if (beforePublish) {
        const hook = beforePublish;
        beforePublish = undefined;
        hook();
      }
      stats.graphqlRequests++;
      if (update.force !== false || !git(["update-ref", update.name, update.afterOid, update.beforeOid], undefined, true)) {
        return respond({ errors: [{ type: "UNPROCESSABLE", message: "Unmatched beforeOid." }] });
      }
      stats.publications++;
      if (losePublicationResponse) {
        losePublicationResponse = false;
        return respond({ message: "Response lost after ref update" }, 502);
      }
      return respond({ data: { updateRefs: { clientMutationId: null } } });
    }
    const route = path.replace(/^\/repos\/fixture\/repo/, "");
    if (route === "") {
      stats.metadataRequests++;
      return respond({ default_branch: "main", node_id: "fixture-id", private: false, visibility: "public", permissions: { push: true }, license: { spdx_id: "MIT" } });
    }
    if(route==="/license"&&method==="GET") {
      const sha=resolve((url.searchParams.get("ref")??"main")+":LICENSE");
      return sha?respond({path:"LICENSE",sha,license:{spdx_id:"MIT"}}):respond({},404);
    }
    const refMatch = route.match(/^\/git\/ref[s]?\/(heads\/.+)$/);
    if (refMatch) {
      const name = `refs/${refMatch[1]}`;
      const sha = resolve(name);
      return sha ? respond({ ref: name, object: { type: "commit", sha } }) : respond({}, 404);
    }
    const match = route.match(/^\/(?:git\/)?(commits|trees|blobs)\/(.+)$/);
    if (match && method === "GET") {
      const [, kind, name] = match;
      const sha = resolve(name);
      if (!sha) return respond({}, 404);
      if (kind === "commits") {
        const [treeSha, ...parents] = line(["show", "-s", "--format=%T %P", sha]).split(" ");
        return respond({ sha, tree: { sha: treeSha }, parents: parents.map((sha) => ({ sha })) });
      }
      if (kind === "blobs") {
        stats.blobReads++;
        const bytes = git(["cat-file", "blob", sha]);
        if ((request.headers.get("accept") ?? "").includes("application/vnd.github.raw")) {
          return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
        }
        return respond({ sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") });
      }
      stats.treeRequests++;
      const rows = git(["ls-tree", "-l", "-z", ...(url.searchParams.has("recursive") ? ["-r"] : []), sha]);
      return respond({ sha, truncated: false, tree: rows.toString().split("\x00").filter(Boolean).map((row) => {
        const tabs = row.indexOf("\t");
        const [mode, type, sha, size] = row.slice(0, tabs).trim().split(/\s+/);
        return { path: row.slice(tabs + 1), mode, type, sha, ...(size === "-" ? {} : { size: Number(size) }) };
      }) });
    }
    if (route.startsWith("/compare/")) {
      const [before, after] = route.slice(9).split("...");
      return respond({ status: git(["merge-base", "--is-ancestor", before, after], undefined, true) ?
        "ahead" : "diverged" });
    }
    if (method === "POST") {
      const input = await request.json();
      if (route === "/git/blobs") {
        stats.blobWrites++;
        return respond({ sha: blob(Buffer.from(input.content, input.encoding)) }, 201);
      }
      if (route === "/git/trees") {
        const normalized = input.tree.map((entry) => ({
          ...entry,
          sha: entry.content === undefined ? entry.sha
            : blob(Buffer.from(entry.content, "utf8")),
          mode: entry.mode ?? "100644",
        }));
        for (const entry of normalized) {
          if (entry.sha && line(["cat-file", "-t", entry.sha], undefined, true) !== "blob") return respond({}, 422);
        }
        return respond({ sha: tree(input.base_tree, normalized) }, 201);
      }
      if (route === "/git/commits") {
        return respond({ sha: commit(input.tree, input.message, input.parents) }, 201);
      }
    }
    return respond({}, 404);
  }
  return {
    stats, seed, fetch, head: (branch = "main") => resolve(ref(branch)),
    armLostResponse: () => { losePublicationResponse = true; },
    file: (rev, path) => git(["cat-file", "blob", `${rev}:${path}`]),
    armFailure: (path, status, body) => { failure = { path, status, body, checkAuth: true }; },
    armRace: (to) => { beforePublish = () => { git(["update-ref", ref(), to]); }; },
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}
