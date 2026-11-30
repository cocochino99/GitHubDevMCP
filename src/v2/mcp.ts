import { z } from "zod";
import { commitFiles, verifyCommit } from "./commit";
import { ToolError, githubStatus, githubDiagnostics } from "./errors";
import { readFile, searchRepository } from "./files";
import { GitHub } from "./github";
import {
  CHUNK_BYTES,
  COMMIT_REQUEST_BUDGET,
  MAX_BLOB_BYTES,
  MAX_OPERATIONS,
  READ_REQUEST_BUDGET,
  SEARCH_REQUEST_BUDGET,
  V3_REQUEST_BUDGET,
  VERIFY_REQUEST_BUDGET,
} from "./limits";
import {
  codeOutlineInput,
  commitInput,
  readInput,
  repoMapInput,
  searchInput,
  structuredEditInput,
  uploadInput,
  verifyInput,
} from "./schema";
import type { UploadSession } from "./upload";
import { buildRepoMap } from "../v3/repomap";
import { importInput } from "../v3/import";
import { editStructured, searchStructured } from "../v3/structured";
import { navigateSymbols, outlineFile } from "../v3/symbols";

type Id = string | number;
type JsonRecord = Record<string, unknown>;
type Rpc = { id: Id; method: string; params?: JsonRecord };
type Env = {
  GITHUB_PAT: string;
  GEMINI_DIAGNOSTICS?: string;
  CHATGPT_ISSUER?: string;
  UPLOADS?: DurableObjectNamespace<UploadSession>;
};

function record(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schema(value: z.ZodType): JsonRecord {
  const { $schema, ...input } = z.toJSONSchema(value);
  return input;
}

function tool(name: string, description: string, inputSchema: JsonRecord, readOnly: boolean, destructive = false) {
  return { name, description, inputSchema, annotations: { readOnlyHint: readOnly, destructiveHint: destructive,
    idempotentHint: readOnly, openWorldHint: true } };
}

const opFields = {
  path: { type: "string", description: "Destination path relative to the repository root." },
  kind: { type: "string", enum: ["patch", "replace", "copy", "blob", "upload", "delete"] },
  expected_blob_sha: { type: "string", description: "Exact destination Blob SHA, the word pending after an earlier operation on this same path, or absent for a new path." },
  patch: { type: "string", description: "Single-file unified diff for patch. A patch against absent creates a new text file." },
  old_text: { type: "string", description: "Exact original text for replace, including line endings." },
  new_text: { type: "string", description: "Literal replacement text, possibly empty." },
  expected_occurrences: { type: "integer", description: "Exact number of replacements. Default 1." },
  replacements: {
    type: "array", minItems: 1, maxItems: 32, description: "Several exact replacements applied in order to this file.",
    items: { type: "object", additionalProperties: false, properties: {
      old_text: { type: "string" }, new_text: { type: "string" }, expected_occurrences: { type: "integer" },
    }, required: ["old_text", "new_text"] },
  },
  from_path: { type: "string", description: "Source path for copy. The original stays in place." },
  from_blob_sha: { type: "string", description: "Exact source Blob SHA for copy. Omit with from_transaction." },
  from_commit_sha: { type: "string", description: "Source commit SHA for copy. Defaults to the original branch head." },
  from_transaction: { type: "boolean", description: "Copy the in-transaction result of from_path produced earlier in this call." },
  blob_sha: { type: "string", description: "Existing Blob SHA in this repository for blob." },
  mode: { type: "string", enum: ["100644", "100755"], description: "Optional file mode for blob or upload." },
  upload_id: { type: "string", description: "Sealed upload ID for upload." },
};

const commitSchema = schema(commitInput.omit({ operations: true })) as {
  properties: JsonRecord; required: string[];
};
commitSchema.properties.operations = {
  type: "array", minItems: 1, maxItems: MAX_OPERATIONS, items: {
    type: "object", properties: opFields, required: ["path", "kind", "expected_blob_sha"], additionalProperties: false,
  },
};
commitSchema.required.push("operations");

const tools = [
  tool("v3_import_repository", "Server-side public GitHub source import: preview pins source commit and target HEAD; step stages a bounded batch and resumes completed Blob writes; status/details show progress; publish atomically updates the branch after complete verification. update=true uses existing provenance and protects local edits; no automatic deletions. No source bytes returned.", { type: "object", properties: { action: { type: "string", enum: ["preview", "status", "step", "publish", "details"] }, source: schema(importInput.options[0].shape.source), source_ref: { type: "string" }, target: schema(importInput.options[0].shape.target), target_branch: { type: "string" }, expected_head_sha: { type: "string" }, target_directory: { type: "string" }, paths: { type: "array", items: { type: "string" } }, include: { type: "array", items: { type: "string" } }, exclude: { type: "array", items: { type: "string" } }, mappings: { type: "array", items: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"], additionalProperties: false } }, conflict: { type: "string", enum: ["fail", "replace"] }, acknowledge_license_risk: { type: "boolean" }, update: { type: "boolean" }, message: { type: "string" }, job_id: { type: "string" }, offset: { type: "integer" } }, required: ["action"], additionalProperties: false }, false, true),
  tool("v2_read_file",
    "Read a bounded UTF-8 page or multiple line ranges (ranges) from a GitHub file in one Blob fetch. Start at 1-based start_line, byte_offset, or pass ranges=[{start_line,end_line}]. Set with_line_numbers=true for numbered_text alongside raw text. Returns Commit SHA and Blob SHA for safe edits.",
    schema(readInput), true),
  tool("v2_search_repository",
    "Search one needle or multiple needles in a pinned GitHub commit, with optional context_lines (0-5) merged hunks, or browse the directory tree with list_only=true (zero Blob downloads; supports recursive=false for direct children on large repos). Narrow by directory or suffix. Scans up to max_files=30 source files (or 200 entries in list_only) with deterministic next_after_path pagination.",
    schema(searchInput), true),
  tool("v2_commit_files",
    "Publish all requested changes as one verified atomic commit, or preview with dry_run=true (zero GitHub writes, returns expected SHAs and compact unified diff). Supports patch, replace, replacements, copy, from_transaction, blob, upload, delete, and pending chains up to 32 operations.",
    commitSchema, false, true),
  tool("v2_upload",
    "Stage bytes for v2_commit_files. begin takes owner, repo, bytes and SHA-256. chunk takes upload_id, zero-based index and padded base64 or UTF-8 text, sized from begin. status shows the next index and received bytes. seal verifies the complete SHA-256. Uploads expire after one hour.",
    { type: "object", required: ["action"], additionalProperties: false, properties: {
      action: { type: "string", enum: ["begin", "chunk", "status", "seal"] },
      owner: { type: "string" }, repo: { type: "string" }, bytes: { type: "integer", minimum: 0, maximum: MAX_BLOB_BYTES },
      sha256: { type: "string" }, upload_id: { type: "string" }, index: { type: "integer", minimum: 0 },
      base64: { type: "string", description: "Padded standard base64 for one chunk." },
      text: { type: "string", description: "UTF-8 text for one chunk, an alternative to base64." },
    } }, false),
  tool("v2_verify_commit",
    "Verify an immutable commit and whether the named branch contains it. Optionally match the parent, tree and expected path/Blob pairs. Use absent as a deleted file's SHA.",
    schema(verifyInput), true),
  tool("v3_code_outline",
    "Extract a compact source structure outline (functions, classes, methods, constants, imports, exports, exact UTF-8/UTF-16 ranges, diagnostics; optional include_exports, compact_imports, max_symbols) for a file (action='outline'), or navigate symbol definitions, static imports, and heuristic candidate references across a directory (action='navigate'). Supports Python, TypeScript/TSX, JavaScript/JSX, and Rust, pinned to Commit SHA and Blob SHA.",
    schema(codeOutlineInput), true),
  tool("v3_repo_map",
    "Generate a compact Aider-style personalized PageRank repository map for a directory, highlighting key modules, symbols, imports, and exact line/byte ranges for targeted reading. Paginates deterministically in lexicographic path order with byte-budgeted batches, explicit omission reporting, and within-page keyword/PageRank ranking.",
    schema(repoMapInput), true),
  tool("v3_structured_edit",
    "Search source declarations structurally (mode='search') or apply a verified structural edit (mode='edit') by symbol_name, symbol_kind, and enclosing_scope. expected_matches N edits all N non-overlapping matches atomically; the syntax check runs on the exact committed text and rejections return nothing written. Supports dry_run=true and delegates writes to the V2 atomic CAS commit engine.",
    schema(structuredEditInput), false, true),
];

const names = new Set(tools.map(({ name }) => name));

/** Transport-independent catalog; no upstream MCP call is required. */
export function localToolCatalog(uploads: boolean) {
  return tools.filter(({ name }) => uploads || (name !== "v2_upload" && name !== "v3_import_repository"));
}

export function parseRpc(body: ArrayBuffer, contentType: string | null): Rpc | undefined {
  if (body.byteLength > 2 * 1024 * 1024 || !contentType?.toLowerCase().includes("application/json")) return;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(body));
    if (record(value) && value.jsonrpc === "2.0" && typeof value.method === "string" &&
      (typeof value.id === "string" || typeof value.id === "number")) {
      return { id: value.id, method: value.method, params: record(value.params) ? value.params : undefined };
    }
  } catch {
    // Preserve upstream handling for malformed or non-JSON requests.
  }
}

export function listRequest(rpc: Rpc | undefined): Id | undefined {
  if (rpc?.method === "tools/list" && rpc.params?.cursor === undefined) return rpc.id;
}

export function addTools(body: unknown, id: Id | undefined, uploads: boolean, diagnostics = false): unknown {
  if (id === undefined || !record(body) || body.id !== id || !record(body.result) || !Array.isArray(body.result.tools)) return body;
  const official = body.result.tools;
  const existingNames = new Set(official.map((entry: unknown) => record(entry) ? entry.name : undefined));
  const available = localToolCatalog(uploads).filter(({ name }) => !existingNames.has(name));
  if (diagnostics) console.info("gemini-diagnostic", "tools_list", official.length, available.length);
  return { ...body, result: { ...body.result, tools: [...available, ...official] } };
}

function validated<T>(shape: z.ZodType<T>, args: unknown): T {
  const input = shape.safeParse(args);
  if (input.success) return input.data;
  const fields = [...new Set(input.error.issues.map((issue) => issue.path.join(".") || "arguments"))];
  throw new ToolError("invalid_arguments", "Check the tool schema and required fields.", { fields });
}

function response(request: Request, id: Id, value: unknown, isError = false, metric?: { tool: string; started: number }): Response {
  const result = JSON.stringify({ jsonrpc: "2.0", id, result: {
    content: [{ type: "text", text: JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  } });
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  const sse = accept.includes("text/event-stream") && !accept.includes("application/json");
  const headers = new Headers({ "content-type": sse ? "text/event-stream; charset=utf-8" : "application/json; charset=utf-8",
    "cache-control": "no-store" });
  for (const name of ["mcp-session-id", "mcp-protocol-version"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const body = sse ? `event: message\ndata: ${result}\n\n` : result;
  if (metric) {
    console.info("chatgpt-mcp", JSON.stringify({
      tool: metric.tool,
      ok: !isError,
      response_bytes: new TextEncoder().encode(body).byteLength,
      elapsed_ms: Math.round(performance.now() - metric.started),
    }));
  }
  return new Response(body, { headers });
}

export async function handleLocal(request: Request, rpc: Rpc | undefined, env: Env, client: string | undefined) {
  const name = rpc?.params?.name;
  if (!rpc || rpc.method !== "tools/call" || typeof name !== "string" || !names.has(name)) return;
  const metric = env.CHATGPT_ISSUER ? { tool: name, started: performance.now() } : undefined;
  const executed = await executeLocalTool(name, rpc.params?.arguments, env, client);
  return response(request, rpc.id, executed.value, executed.isError, metric);
}

/** Shared tool execution for the legacy proxy and a future SDK-owned MCP transport.
 * Authorization must already have been verified by the caller. */
export async function executeLocalTool(name: string, args: unknown, env: Env, client: string | undefined):
  Promise<{ value: unknown; isError: boolean }> {
  if (!names.has(name)) return {
    value: { code: "unknown_tool", message: "Unknown local tool." }, isError: true,
  };
  const github = (repo: { owner: string; repo: string }, requestBudget: number) =>
    new GitHub(repo, env.GITHUB_PAT, { requestBudget, diagnostics: env.GEMINI_DIAGNOSTICS === "1" });
  const repoKey = (repo: { owner: string; repo: string }) => `${repo.owner}/${repo.repo}`.toLowerCase();
  const uploadStub = (id: string) => {
    if (!env.UPLOADS || !client) throw new ToolError("uploads_unavailable", "Upload storage is unavailable for this client.");
    return env.UPLOADS.get(env.UPLOADS.idFromName(JSON.stringify([client, id])));
  };
  const runUpload = async (id: string, action: Parameters<UploadSession["run"]>[0]) => {
    const result = await uploadStub(id).run(action);
    if ("error" in result) throw new ToolError(result.error, result.message);
    return result;
  };

  try {
    let result;
    switch (name) {
      case "v3_import_repository": {
        const input = validated(importInput, args);
        if (!env.UPLOADS || !client) throw new ToolError("uploads_unavailable", "Authenticated import storage is unavailable.");
        const id = input.action === "preview" ? crypto.randomUUID() : input.job_id;
        const stub = env.UPLOADS.get(env.UPLOADS.idFromName(JSON.stringify([client, "source-import-v31", id])));
        const reply = await stub.runSourceImport(input, env.GITHUB_PAT);
        return { isError: reply.isError, value: { job_id: id, ...reply.value } };
      }
      case "v2_read_file": {
        const input = validated(readInput, args);
        result = await readFile(github(input, READ_REQUEST_BUDGET), input);
        break;
      }
      case "v2_search_repository": {
        const input = validated(searchInput, args);
        result = await searchRepository(github(input, SEARCH_REQUEST_BUDGET), input);
        break;
      }
      case "v2_commit_files": {
        const input = validated(commitInput, args);
        result = await commitFiles(github(input, COMMIT_REQUEST_BUDGET), input, async (id) => {
          const upload = await runUpload(id, { action: "read", repository: repoKey(input) });
          if ("data" in upload) return upload.data;
          throw new ToolError("invalid_upload", "Upload bytes are unavailable.");
        });
        break;
      }
      case "v2_verify_commit": {
        const input = validated(verifyInput, args);
        result = await verifyCommit(github(input, VERIFY_REQUEST_BUDGET), input);
        break;
      }
      case "v2_upload": {
        const input = validated(uploadInput, args);
        const id = input.action === "begin" ? crypto.randomUUID() : input.upload_id;
        const state = await runUpload(id, input.action === "begin" ?
          { action: "begin", repository: repoKey(input), bytes: input.bytes, sha256: input.sha256 } : input);
        if ("data" in state) throw new ToolError("invalid_upload", "Upload metadata is unavailable.");
        result = { upload_id: id, bytes: state.bytes, sha256: state.sha256, chunk_bytes: CHUNK_BYTES,
          received_bytes: Math.min(state.next * CHUNK_BYTES, state.bytes),
          next_index: state.next, sealed: state.sealed, expires_at: new Date(state.expiresAt).toISOString() };
        break;
      }
      case "v3_code_outline": {
        const input = validated(codeOutlineInput, args);
        const git = github(input, V3_REQUEST_BUDGET);
        result = (input.action ?? "outline") === "outline"
          ? await outlineFile(git, {
            path: input.path!,
            ref: input.ref,
            include_imports: input.include_imports,
            include_exports: input.include_exports,
            include_diagnostics: input.include_diagnostics,
            compact_imports: input.compact_imports,
            max_symbols: input.max_symbols,
          })
          : await navigateSymbols(git, {
            symbol: input.symbol!,
            ref: input.ref,
            directory: input.directory,
            suffix: input.suffix,
            max_files: input.max_files,
            after_path: input.after_path,
          });
        break;
      }
      case "v3_repo_map": {
        const input = validated(repoMapInput, args);
        result = await buildRepoMap(github(input, V3_REQUEST_BUDGET), input);
        break;
      }
      case "v3_structured_edit": {
        const input = validated(structuredEditInput, args);
        if ((input.mode ?? "search") === "search") {
          result = await searchStructured(github(input, V3_REQUEST_BUDGET), {
            owner: input.owner,
            repo: input.repo,
            path: input.path,
            ref: input.ref,
            symbol_name: input.symbol_name,
            symbol_kind: input.symbol_kind,
            enclosing_scope: input.enclosing_scope,
            contains_text: input.contains_text,
          });
        } else {
          result = await editStructured(github(input, COMMIT_REQUEST_BUDGET), {
            owner: input.owner,
            repo: input.repo,
            branch: input.branch!,
            expected_head_sha: input.expected_head_sha!,
            expected_blob_sha: input.expected_blob_sha!,
            path: input.path,
            message: input.message!,
            symbol_name: input.symbol_name!,
            symbol_kind: input.symbol_kind,
            enclosing_scope: input.enclosing_scope,
            replacement_text: input.replacement_text!,
            expected_matches: input.expected_matches,
            dry_run: input.dry_run,
            syntax_check: input.syntax_check,
            allow_syntax_regression: input.allow_syntax_regression,
          }, async (id) => {
            const upload = await runUpload(id, { action: "read", repository: repoKey(input) });
            if ("data" in upload) return upload.data;
            throw new ToolError("invalid_upload", "Upload bytes are unavailable.");
          });
        }
        break;
      }
    }
    return { value: result, isError: false };
  } catch (error) {
    if (error instanceof ToolError) {
      return { value: { code: error.code, message: error.message, ...error.details }, isError: true };
    }
    const status = githubStatus(error);
    return { value: {
      code: "github_or_storage_error",
      message: "GitHub or upload storage did not complete the operation.",
      ...(status === undefined ? {} : { github_status: status }),
      ...githubDiagnostics(error),
    }, isError: true };
  }
}
