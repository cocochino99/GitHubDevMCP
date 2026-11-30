import { Octokit } from "@octokit/rest";
import pLimit from "p-limit";
import { ObjectCache, objectCache, type CacheStats } from "./cache";
import { ToolError, githubStatus, githubFailure, unwrapGitHubError } from "./errors";
import {
  CACHE_META_TTL_MS,
  GRAPHQL_BLOB_BATCH,
  MAX_BLOB_BYTES,
  MAX_TREE_BYTES,
  MAX_TREE_ENTRIES,
  VERSION,
} from "./limits";

export type Repo = { owner: string; repo: string };
export type RegularMode = "100644" | "100755";
export type Entry = { path?: string; mode?: string; type?: string; sha?: string | null; size?: number };
export type TreeChange = { path: string; type: "blob"; mode: RegularMode; sha: string | null };
export type TreeEntryInput = {
  path: string;
  type: "blob";
  mode: RegularMode;
  sha?: string | null;
  content?: string;
};
export type BlobTextResult =
  | { sha: string; ok: true; text: string; size: number }
  | { sha: string; ok: false; reason: "binary" | "graphql_error" | "integrity"; detail?: string };

export type GitHubStats = {
  api_requests: number;
  cache: CacheStats;
  graphql_batches: number;
  graphql_retries: number;
  blob_downloads: number;
};

type TreeReader = (sha: string) => Promise<Entry[]>;
type GitHubOptions = { budget?: number; requestBudget?: number; diagnostics?: boolean };

function githubHttpError(status: number, message: string): Error & { status: number } {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

export class Snapshot {
  constructor(
    readonly commit: string,
    readonly tree: string,
    private readonly children: TreeReader,
  ) {}

  async entry(path: string): Promise<Entry | undefined> {
    let tree = this.tree;
    const components = path.split("/");
    for (const [i, name] of components.entries()) {
      const entry = (await this.children(tree)).find((candidate) => candidate.path === name);
      if (!entry || i === components.length - 1) return entry;
      if (entry.type !== "tree" || !entry.sha) {
        throw new ToolError("invalid_path", "A parent component is not a directory.", { path });
      }
      tree = entry.sha;
    }
  }
}

export function regular(entry: Entry | undefined, path: string): { sha: string; mode: RegularMode; size?: number } {
  if (!entry) throw new ToolError("file_not_found", "No file at this path in the selected commit.", { path });
  if (entry.type !== "blob" || !entry.sha || (entry.mode !== "100644" && entry.mode !== "100755")) {
    throw new ToolError("unsupported_file", "Use a regular Git file. Symlinks and submodules are excluded.", { path });
  }
  return { sha: entry.sha, mode: entry.mode, size: entry.size };
}

export class GitHub {
  readonly octokit: Octokit;
  private readonly repo: Repo;
  private readonly repoKey: string;
  private readonly token: string;
  private readonly budget: number;
  private readonly diagnostics: boolean;
  private readonly cachePromise: Promise<ObjectCache>;
  private cacheBaseline?: CacheStats;
  private requests = 0;
  private graphqlBatches = 0;
  private graphqlRetries = 0;
  private blobDownloads = 0;

  constructor({ owner, repo }: Repo, token: string, options: GitHubOptions = {}) {
    this.repo = { owner, repo };
    this.repoKey = `${owner}/${repo}`.toLowerCase();
    this.token = token;
    this.budget = options.requestBudget ?? options.budget ?? 48;
    this.diagnostics = options.diagnostics === true;
    this.cachePromise = objectCache(token);
    this.octokit = new Octokit({
      auth: token,
      userAgent: `GitHubDevMCP-V2/${VERSION}`,
      log: { debug() {}, info() {}, warn() {}, error() {} },
      request: {
        fetch: async (input: string, init: RequestInit) => this.authorizedFetch(input, init),
      },
    });
    // The pinned Octokit fetch-wrapper converts thrown custom-fetch errors
    // into a synthetic 500 with .cause. Restore the original structured
    // error at the request boundary so both status handling and MCP see it.
    this.octokit.hook.error("request", (error) => {
      throw unwrapGitHubError(error);
    });
  }

  private async authorizedFetch(input: string, init: RequestInit = {}): Promise<Response> {
    if (++this.requests > this.budget) {
      throw new ToolError(
        "request_limit",
        "Narrow the directory or reduce the number of operations.",
        { limit: this.budget },
      );
    }
    const url = new URL(input);
    if (url.origin !== "https://api.github.com") {
      throw new ToolError("github_endpoint", "Unexpected GitHub API endpoint.");
    }
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    // Both local REST/GraphQL and the hosted MCP proxy use the same Bearer credential.
    headers.set("authorization", `Bearer ${this.token}`);
    if (!headers.has("x-github-api-version")) headers.set("x-github-api-version", "2022-11-28");
    const options: RequestInit = { ...init, headers, redirect: "manual" };
    const path = url.pathname;
    const stage = path === "/graphql" ? "graphql" :
      /\/git\/blobs$/.test(path) && method === "POST" ? "create_blob" :
      /\/git\/trees$/.test(path) && method === "POST" ? "create_tree" :
      /\/git\/commits$/.test(path) && method === "POST" ? "create_commit" :
      /\/git\/ref[s]?\//.test(path) ? "read_ref" :
      /\/git\/commits\//.test(path) ? "read_commit" :
      /\/git\/trees\//.test(path) ? "read_tree" :
      /\/git\/blobs\//.test(path) ? "read_blob" :
      /\/compare\//.test(path) ? "compare_commits" : "repository_read";
    let response: Response;
    try {
      response = await fetch(input, options);
    } catch (error) {
      // Never blindly replay mutations: an upstream may have applied them.
      // Blob batch queries have their own bounded retry; publication has CAS recovery.
      if (method !== "GET" && method !== "HEAD") throw error;
      if (++this.requests > this.budget) throw new ToolError("request_limit", "GitHub request limit reached.");
      await new Promise((resolve) => setTimeout(resolve, 250));
      response = await fetch(input, options);
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new ToolError("github_redirect", "Use the canonical GitHub repository name.");
    }
    if (!response.ok) {
      const failureStage = path === "/graphql" && typeof init.body === "string" &&
        init.body.includes("mutation Publish(") ? "publish_update_refs" : stage;
      throw await githubFailure(response, method, path, failureStage, this.token);
    }
    return response;
  }

  private headers(accept: string): Headers {
    return new Headers({
      accept,
      authorization: `Bearer ${this.token}`,
      "user-agent": `GitHubDevMCP-V2/${VERSION}`,
      "x-github-api-version": "2022-11-28",
    });
  }

  private async cache(): Promise<ObjectCache> {
    const cache = await this.cachePromise;
    if (!this.cacheBaseline) this.cacheBaseline = cache.snapshot();
    return cache;
  }

  private key(kind: string, id: string): string {
    return `${this.repoKey}|${kind}|${id}`;
  }

  getCache(): Promise<ObjectCache> {
    return this.cache();
  }

  getRepoKey(): string {
    return this.repoKey;
  }

  async stats(): Promise<GitHubStats> {
    const cache = await this.cache();
    return {
      api_requests: this.requests,
      cache: cache.delta(this.cacheBaseline),
      graphql_batches: this.graphqlBatches,
      graphql_retries: this.graphqlRetries,
      blob_downloads: this.blobDownloads,
    };
  }

  async metadata() {
    const cache = await this.cache();
    return cache.load(
      this.key("repo", "metadata"),
      async () => (await this.octokit.rest.repos.get(this.repo)).data,
      (value) => ({ kind: "json", value, size: 2048 }),
      CACHE_META_TTL_MS,
    );
  }

  async head(branch: string): Promise<string> {
    // Branch heads are mutable and deliberately never cached.
    const { data } = await this.octokit.rest.git.getRef({
      ...this.repo,
      ref: `heads/${branch}`,
    });
    if (data.ref !== `refs/heads/${branch}` || data.object.type !== "commit") {
      throw new ToolError("branch_not_found", "The exact branch reference was not returned.");
    }
    return data.object.sha;
  }

  async commit(sha: string) {
    const cache = await this.cache();
    return cache.load(
      this.key("commit", sha),
      async () => (await this.octokit.rest.git.getCommit({ ...this.repo, commit_sha: sha })).data,
      (value) => ({ kind: "json", value, size: 4096 }),
    );
  }

  /** Bypasses the cache for the post-publication remote check. */
  async commitFresh(sha: string) {
    return (await this.octokit.rest.git.getCommit({ ...this.repo, commit_sha: sha })).data;
  }

  async snapshot(ref?: string): Promise<Snapshot> {
    if (!ref) ref = await this.head((await this.metadata()).default_branch);
    const sha = /^[a-f0-9]{40}$/.test(ref)
      ? ref
      : (await this.octokit.rest.repos.getCommit({ ...this.repo, ref, per_page: 1 })).data.sha;
    return this.snapshotFromCommit(await this.commit(sha));
  }

  snapshotFromCommit(commit: { sha: string; tree: { sha: string } }): Snapshot {
    return new Snapshot(commit.sha, commit.tree.sha, (tree) => this.children(tree));
  }

  private async children(tree: string): Promise<Entry[]> {
    const cache = await this.cache();
    return cache.load(
      this.key("tree", `${tree}:0`),
      () => this.fetchTree(tree, false),
      (entries) => ({ kind: "json", value: entries, size: entries.length * 128 }),
    );
  }

  async tree(sha: string, recursive: boolean): Promise<Entry[]> {
    const cache = await this.cache();
    return cache.load(
      this.key("tree", `${sha}:${recursive ? 1 : 0}`),
      () => this.fetchTree(sha, recursive),
      (entries) => ({ kind: "json", value: entries, size: entries.length * 128 }),
    );
  }

  private async fetchTree(sha: string, recursive: boolean): Promise<Entry[]> {
    const url = `https://api.github.com/repos/${this.repo.owner}/${this.repo.repo}/git/trees/${sha}${
      recursive ? "?recursive=1" : ""
    }`;
    const response = await this.authorizedFetch(url, {
      headers: this.headers("application/vnd.github+json"),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw githubHttpError(response.status, "GitHub could not return the selected tree.");
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > MAX_TREE_BYTES) {
      await response.body?.cancel();
      throw new ToolError(
        "tree_too_large",
        "This tree is too large for a Worker call. Search a narrower directory.",
        { content_length: declared },
      );
    }
    const text = await response.text();
    if (text.length > MAX_TREE_BYTES) {
      throw new ToolError(
        "tree_too_large",
        "This tree is too large for a Worker call. Search a narrower directory.",
        { bytes: text.length },
      );
    }
    let data: { tree?: Entry[]; truncated?: boolean };
    try {
      data = JSON.parse(text) as { tree?: Entry[]; truncated?: boolean };
    } catch {
      throw new ToolError("github_response", "GitHub returned an unreadable tree response.");
    }
    if (data.truncated) {
      throw new ToolError(
        "tree_truncated",
        "GitHub truncated this tree. Search a narrower directory.",
      );
    }
    const entries = data.tree ?? [];
    if (entries.length > MAX_TREE_ENTRIES) {
      throw new ToolError(
        "tree_too_large",
        "This tree has too many entries for a Worker call. Search a narrower directory.",
        { entries: entries.length, limit: MAX_TREE_ENTRIES },
      );
    }
    return entries;
  }

  async blob(sha: string, declaredSize: number | undefined, limit = MAX_BLOB_BYTES) {
    if (declaredSize === undefined || declaredSize > limit) {
      throw new ToolError("blob_size", `The selected file must have a known size of at most ${limit} bytes.`);
    }
    const bytes = await this.blobBytes(sha, declaredSize, limit);
    if (bytes.length !== declaredSize) {
      throw new ToolError("blob_integrity", "GitHub returned an unexpected Blob size.");
    }
    return bytes;
  }

  /** Raw blobs skip GitHub's base64 JSON envelope, saving Worker CPU and memory. */
  async blobBytes(sha: string, declaredSize?: number, limit = MAX_BLOB_BYTES) {
    if (declaredSize !== undefined && declaredSize > limit) {
      throw new ToolError("blob_size", `The selected file must have a known size of at most ${limit} bytes.`);
    }
    const cache = await this.cache();
    const bytes = await cache.load(
      this.key("blob", sha),
      async () => {
        this.blobDownloads += 1;
        const response = await this.authorizedFetch(
          `https://api.github.com/repos/${this.repo.owner}/${this.repo.repo}/git/blobs/${sha}`,
          { headers: this.headers("application/vnd.github.raw") },
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw githubHttpError(response.status, "GitHub could not return the selected Blob.");
        }
        const length=Number(response.headers.get("content-length")??0);
        if(length>limit) {await response.body?.cancel();throw new ToolError("blob_size","GitHub Blob exceeds the configured transfer envelope.",{limit});}
        const reader=response.body?.getReader();
        if(!reader) return new Uint8Array();
        const chunks:Uint8Array[]=[];
        let total=0;
        try {
          while(true) {
            const {done,value}=await reader.read();if(done)break;
            total+=value.byteLength;
            if(total>limit||(declaredSize!==undefined&&total>declaredSize)) {await reader.cancel();throw new ToolError("blob_size","GitHub Blob exceeded its declared size or transfer envelope.",{limit,declared_size:declaredSize});}
            chunks.push(value);
          }
        } finally {reader.releaseLock();}
        const data=new Uint8Array(total);
        let offset=0;for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.byteLength;}
        return data;
      },
      (value) => ({ kind: "bytes", value, size: value.length }),
    );
    if (bytes.length > limit) {
      throw new ToolError("blob_size", `The selected file is larger than ${limit} bytes.`);
    }
    return bytes;
  }

  /**
   * Batch textual blobs through one GraphQL request. GitHub truncates Blob.text
   * near 500 KiB, so callers only pass blobs of at most 256 KiB and the server
   * verifies every oid and byteSize before using the text.
   */
  async blobTexts(
    commit: string,
    items: { path: string; sha: string; size: number }[],
  ): Promise<Map<string, BlobTextResult>> {
    const result = new Map<string, BlobTextResult>();
    const batches: { path: string; sha: string; size: number }[][] = [];
    for (let offset = 0; offset < items.length; offset += GRAPHQL_BLOB_BATCH) {
      batches.push(items.slice(offset, offset + GRAPHQL_BLOB_BATCH));
    }
    const limit = pLimit(2);
    await Promise.all(batches.map((batch) => limit(async () => {
      this.graphqlBatches += 1;
      const outcome = await this.fetchBlobBatch(commit, batch, result);
      if (outcome === "transport") {
        this.graphqlRetries += 1;
        await this.fetchBlobBatch(commit, batch, result);
      }
    })));
    return result;
  }

  private async fetchBlobBatch(
    commit: string,
    batch: { path: string; sha: string; size: number }[],
    result: Map<string, BlobTextResult>,
  ): Promise<"ok" | "transport"> {
    const fields = batch
      .map(
        (item, index) =>
          `b${index}: object(expression: ${JSON.stringify(`${commit}:${item.path}`)}) { ... on Blob { oid byteSize isBinary text } }`,
      )
      .join("\n");
    const query = `query { repository(owner: ${JSON.stringify(this.repo.owner)}, name: ${JSON.stringify(this.repo.repo)}) { ${fields} } }`;
    let data:
      | Record<string, { oid?: string; byteSize?: number; isBinary?: boolean; text?: string | null } | null>
      | undefined;
    try {
      const response = await this.authorizedFetch("https://api.github.com/graphql", {
        method: "POST",
        headers: new Headers({
          ...Object.fromEntries(this.headers("application/json")),
          "content-type": "application/json",
        }),
        body: JSON.stringify({ query }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw githubHttpError(response.status, "GitHub GraphQL did not complete the Blob batch.");
      }
      const payload = (await response.json()) as {
        data?: { repository?: Record<string, unknown> };
        errors?: unknown[];
      };
      if (payload.errors?.length || !payload.data?.repository) {
        throw new ToolError("graphql_error", "GitHub GraphQL returned errors for the Blob batch.");
      }
      data = payload.data.repository as typeof data;
    } catch (error) {
      if (this.diagnostics) {
        console.info("v2-graphql-batch", error instanceof Error ? error.message : "failed");
      }
      for (const item of batch) {
        result.set(item.sha, {
          sha: item.sha,
          ok: false,
          reason: "graphql_error",
          detail: error instanceof Error ? error.message : "GraphQL batch failed",
        });
      }
      return "transport";
    }
    batch.forEach((item, index) => {
      const blob = data?.[`b${index}`];
      if (!blob) {
        result.set(item.sha, { sha: item.sha, ok: false, reason: "graphql_error", detail: "Blob was not returned." });
        return;
      }
      if (blob.oid !== item.sha || blob.byteSize !== item.size) {
        result.set(item.sha, {
          sha: item.sha,
          ok: false,
          reason: "integrity",
          detail: "GitHub returned different Blob metadata.",
        });
        return;
      }
      if (blob.isBinary || typeof blob.text !== "string" || blob.text.includes("\0")) {
        result.set(item.sha, { sha: item.sha, ok: false, reason: "binary" });
        return;
      }
      result.set(item.sha, { sha: item.sha, ok: true, text: blob.text, size: item.size });
    });
    return "ok";
  }

  async createTree(baseTree: string, entries: TreeEntryInput[]) {
    const { data } = await this.octokit.rest.git.createTree({
      ...this.repo,
      base_tree: baseTree,
      tree: entries as never,
    });
    return data.sha;
  }

  async createCommitFromTree(parent: string, message: string, tree: string) {
    const commit = await this.octokit.rest.git.createCommit({
      ...this.repo,
      parents: [parent],
      message,
      tree,
    });
    return commit.data.sha;
  }

  async createBlob(bytes: Uint8Array<ArrayBuffer>, expected: string) {
    const { data } = await this.octokit.rest.git.createBlob({
      ...this.repo,
      content: bytes.toBase64(),
      encoding: "base64",
    });
    if (data.sha !== expected) {
      throw new ToolError("blob_integrity", "GitHub returned an unexpected new Blob SHA.");
    }
  }

  async publish(repositoryId: string, branch: string, beforeOid: string, afterOid: string) {
    // Explicit transport avoids opaque GraphQL client errors and mutation retries.
    const response = await this.authorizedFetch("https://api.github.com/graphql", {
      method: "POST",
      headers: new Headers({ ...Object.fromEntries(this.headers("application/json")),
        "content-type": "application/json" }),
      body: JSON.stringify({
        query: "mutation Publish($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
        variables: { input: { repositoryId,
          refUpdates: [{ name: `refs/heads/${branch}`, beforeOid, afterOid, force: false }] } },
      }),
    });
    const payload = await response.json() as { data?: { updateRefs?: unknown }; errors?: unknown[] };
    if (payload.errors?.length) {
      throw await githubFailure(response, "POST", "/graphql", "publish_update_refs", this.token, payload);
    }
    if (!payload.data?.updateRefs) {
      throw new ToolError("github_response", "GitHub did not acknowledge the ref mutation.");
    }
  }

  async contains(head: string, sha: string): Promise<boolean | null> {
    if (head === sha) return true;
    try {
      const result = await this.octokit.rest.repos.compareCommitsWithBasehead({
        ...this.repo,
        basehead: `${sha}...${head}`,
        per_page: 1,
      });
      return result.data.status === "ahead" || result.data.status === "identical";
    } catch (error) {
      if (githubStatus(error) === 404) return null;
      throw error;
    }
  }
}
