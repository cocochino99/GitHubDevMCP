import { z } from "zod";
import {
  CHUNK_BYTES,
  MAX_BLOB_BYTES,
  MAX_CONTEXT_LINES,
  MAX_LIST_ENTRIES,
  MAX_OPERATIONS,
  MAX_PAGE_BYTES,
  MAX_READ_RANGES,
  MAX_SEARCH_FILES,
  MAX_SEARCH_NEEDLES,
  V3_MAX_NAVIGATE_FILES,
  V3_MAX_REPOMAP_FILES,
} from "./limits";

const component = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.-]+$/).refine(
  (value) => value !== "." && value !== "..",
);
export const repository = z.object({ owner: component, repo: component }).strict();
export const sha = z.string().regex(/^[a-f0-9]{40}$/);
const shaOrAbsent = z.string().regex(/^(?:[a-f0-9]{40}|absent)$/);
const shaOrPending = z.string().regex(/^(?:[a-f0-9]{40}|pending)$/);
const shaPendingAbsent = z.string().regex(/^(?:[a-f0-9]{40}|pending|absent)$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const path = z.string().min(1).max(1024).refine(
  (value) => !/[\\\u0000-\u001f\u007f]/u.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"),
  "Use a repository-relative Git file path.",
);
const branch = z.string().min(1).max(240).refine((value) =>
  value !== "@" && !value.startsWith("refs/") && !value.endsWith(".") &&
  !/[ ~^:?*\[\\\u0000-\u001f\u007f]/u.test(value) && !value.includes("..") && !value.includes("@{") &&
  value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")),
  "Use a branch name without refs/heads/.",
);
const ref = z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const size = (max: number) => z.number().int().min(0).max(max);
const uploadId = z.uuid({ version: "v4" });
const mode = z.enum(["100644", "100755"]);
const target = { path, expected_blob_sha: shaOrAbsent };
const chainedTarget = { path, expected_blob_sha: shaPendingAbsent };
const occurrences = z.number().int().min(1).max(1000).optional();
const replacement = z.object({
  old_text: z.string().min(1).max(48 * 1024),
  new_text: z.string().max(48 * 1024),
  expected_occurrences: occurrences,
}).strict();

const patchOp = z.object({
  ...chainedTarget, kind: z.literal("patch"), patch: z.string().min(1).max(48 * 1024),
}).strict();
const replaceOp = z.object({
  ...chainedTarget, kind: z.literal("replace"),
  old_text: z.string().min(1).max(48 * 1024).optional(),
  new_text: z.string().max(48 * 1024).optional(),
  expected_occurrences: occurrences,
  replacements: z.array(replacement).min(1).max(32).optional(),
}).strict().refine(
  (op) => op.replacements
    ? op.old_text === undefined && op.new_text === undefined && op.expected_occurrences === undefined
    : op.old_text !== undefined && op.new_text !== undefined,
  "Provide old_text with new_text, or a replacements array.",
);
const copyOp = z.object({
  ...target, kind: z.literal("copy"), from_path: path,
  from_commit_sha: sha.optional(), from_blob_sha: sha.optional(), from_transaction: z.boolean().optional(),
}).strict().refine(
  (op) => op.from_transaction === true
    ? op.from_blob_sha === undefined && op.from_commit_sha === undefined
    : op.from_blob_sha !== undefined,
  "copy requires from_blob_sha unless from_transaction is true.",
);
const blobOp = z.object({
  ...target, kind: z.literal("blob"), blob_sha: sha, mode: mode.optional(),
}).strict();
const uploadOp = z.object({
  ...target, kind: z.literal("upload"), upload_id: uploadId, mode: mode.optional(),
}).strict();
const deleteOp = z.object({
  path, expected_blob_sha: shaOrPending, kind: z.literal("delete"),
}).strict();

const lineRange = z.object({
  start_line: z.number().int().min(1).max(MAX_BLOB_BYTES + 1),
  end_line: z.number().int().min(1).max(MAX_BLOB_BYTES + 1),
}).strict().refine((r) => r.end_line >= r.start_line, "end_line must be >= start_line.");

export const readInput = repository.extend({
  path, ref: ref.optional(),
  start_line: z.number().int().min(1).max(MAX_BLOB_BYTES + 1).optional(),
  byte_offset: size(MAX_BLOB_BYTES).optional(),
  max_lines: z.number().int().min(1).max(250).optional(),
  max_bytes: z.number().int().min(4).max(MAX_PAGE_BYTES).optional(),
  ranges: z.array(lineRange).min(1).max(MAX_READ_RANGES).optional(),
  with_line_numbers: z.boolean().optional(),
}).refine(
  (args) => !(args.ranges && (args.start_line !== undefined || args.byte_offset !== undefined)),
  "Choose ranges OR start_line/byte_offset, not both.",
).refine(
  (args) => args.start_line === undefined || args.byte_offset === undefined,
  "Choose start_line or byte_offset.",
);

const searchNeedle = z.string().min(1).max(256).refine((value) => !/[\r\n\x00]/u.test(value));

export const searchInput = repository.extend({
  ref: ref.optional(), directory: path.optional(),
  needle: searchNeedle.optional(),
  needles: z.array(searchNeedle).min(1).max(MAX_SEARCH_NEEDLES).optional(),
  suffix: z.string().min(1).max(32).optional(),
  case_sensitive: z.boolean().optional(),
  after_path: path.optional(),
  max_files: z.number().int().min(1).max(MAX_LIST_ENTRIES).optional(),
  include_excluded: z.boolean().optional(),
  context_lines: z.number().int().min(0).max(MAX_CONTEXT_LINES).optional(),
  list_only: z.boolean().optional(),
  recursive: z.boolean().optional(),
}).refine(
  (args) => args.list_only === true || args.needle !== undefined || (args.needles !== undefined && args.needles.length > 0),
  "Provide needle, needles, or set list_only=true.",
).refine(
  (args) => args.list_only === true || args.max_files === undefined || args.max_files <= MAX_SEARCH_FILES,
  `max_files must be at most ${MAX_SEARCH_FILES} unless list_only=true.`,
).refine(
  (args) => args.recursive === undefined || args.list_only === true,
  "recursive is supported only when list_only=true.",
);

export const commitInput = repository.extend({
  branch, expected_head_sha: sha,
  message: z.string().trim().min(1).max(4096),
  dry_run: z.boolean().optional(),
  operations: z.array(z.union([patchOp, replaceOp, copyOp, blobOp, uploadOp, deleteOp]))
    .min(1).max(MAX_OPERATIONS),
});
export type CommitInput = z.infer<typeof commitInput>;

export const verifyInput = repository.extend({
  branch, commit_sha: sha, expected_parent_sha: sha.optional(), expected_tree_sha: sha.optional(),
  files: z.array(z.object({ path, sha: shaOrAbsent, mode: mode.optional() }).strict()).max(MAX_OPERATIONS).optional(),
});
export type VerifyInput = z.infer<typeof verifyInput>;

export const uploadInput = z.discriminatedUnion("action", [
  repository.extend({ action: z.literal("begin"), bytes: size(MAX_BLOB_BYTES), sha256 }),
  z.object({
    action: z.literal("chunk"), upload_id: uploadId,
    index: size(Math.ceil(MAX_BLOB_BYTES / CHUNK_BYTES) - 1),
    base64: z.string().min(4).max(Math.ceil(CHUNK_BYTES / 3) * 4).optional(),
    text: z.string().min(1).max(CHUNK_BYTES).optional(),
  }).strict().refine(
    (value) => (value.base64 === undefined) !== (value.text === undefined),
    "Provide base64 or text for a chunk.",
  ),
  z.object({ action: z.literal("status"), upload_id: uploadId }).strict(),
  z.object({ action: z.literal("seal"), upload_id: uploadId }).strict(),
]);

const symbolKind = z.enum([
  "module", "class", "struct", "enum", "trait", "interface", "type_alias",
  "impl", "function", "method", "constant", "variable", "import", "export",
]);

export const codeOutlineInput = repository.extend({
  action: z.enum(["outline", "navigate"]).optional(),
  ref: ref.optional(),
  path: path.optional(),
  symbol: z.string().min(1).max(200).optional(),
  directory: path.optional(),
  suffix: z.string().min(1).max(32).optional(),
  max_files: z.number().int().min(1).max(V3_MAX_NAVIGATE_FILES).optional(),
  after_path: path.optional(),
  include_imports: z.boolean().optional(),
  include_exports: z.boolean().optional(),
  include_diagnostics: z.boolean().optional(),
  compact_imports: z.boolean().optional(),
  max_symbols: z.number().int().min(1).max(400).optional(),
}).refine(
  (args) => (args.action ?? "outline") === "outline" ? args.path !== undefined : args.symbol !== undefined,
  "outline requires path; navigate requires symbol.",
);

export const repoMapInput = repository.extend({
  ref: ref.optional(),
  directory: path.optional(),
  keywords: z.array(z.string().min(1).max(100)).max(20).optional(),
  max_files: z.number().int().min(1).max(V3_MAX_REPOMAP_FILES).optional(),
  max_symbols_per_file: z.number().int().min(1).max(40).optional(),
  after_path: path.optional(),
});

export const structuredEditInput = repository.extend({
  mode: z.enum(["search", "edit"]).optional(),
  path,
  ref: ref.optional(),
  branch: branch.optional(),
  expected_head_sha: sha.optional(),
  expected_blob_sha: sha.optional(),
  message: z.string().trim().min(1).max(4096).optional(),
  symbol_name: z.string().min(1).max(200).optional(),
  symbol_kind: symbolKind.optional(),
  enclosing_scope: z.string().max(200).optional(),
  contains_text: z.string().min(1).max(1000).optional(),
  replacement_text: z.string().max(48 * 1024).optional(),
  expected_matches: z.number().int().min(1).max(20).optional(),
  dry_run: z.boolean().optional(),
  syntax_check: z.boolean().optional(),
  allow_syntax_regression: z.boolean().optional(),
}).refine(
  (args) => (args.mode ?? "search") === "search" || (
    args.branch !== undefined &&
    args.expected_head_sha !== undefined &&
    args.expected_blob_sha !== undefined &&
    args.message !== undefined &&
    args.symbol_name !== undefined &&
    args.replacement_text !== undefined
  ),
  "mode='edit' requires branch, expected_head_sha, expected_blob_sha, message, symbol_name, and replacement_text.",
);
