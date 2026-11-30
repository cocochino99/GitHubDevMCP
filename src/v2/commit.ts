import { applyPatch, createTwoFilesPatch, parsePatch } from "diff";
import pLimit from "p-limit";
import { gitBlobSha, textOf, utf8 } from "./bytes";
import { ToolError, githubStatus, githubDiagnostics } from "./errors";
import {
  GitHub,
  regular,
  type Entry,
  type RegularMode,
  type TreeEntryInput,
} from "./github";
import { DRY_RUN_DIFF_MAX_BYTES, INLINE_TREE_BYTES, MAX_BLOB_BYTES, MAX_COMMIT_BYTES } from "./limits";
import type { CommitInput, VerifyInput } from "./schema";

type UploadReader = (id: string) => Promise<Uint8Array<ArrayBuffer>>;
type Op = CommitInput["operations"][number];
type Replacement = { old_text: string; new_text: string; expected_occurrences?: number };
type Staged = {
  sha: string;
  mode: RegularMode;
  deleted: boolean;
  size?: number;
  text?: string;
  bytes?: Uint8Array<ArrayBuffer>;
};

function lineSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  const a = left.trim();
  const b = right.trim();
  if (!a || !b) return 0;
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && prefix < 64 && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && suffix < 16 &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const ratio = (prefix + suffix) / Math.max(Math.min(a.length, b.length), 8);
  if (a.includes(b) || b.includes(a)) return Math.max(ratio, 0.6);
  return ratio;
}

/** Diagnostic aid adapted from Aider's find_similar_lines (Apache-2.0). It only
 * suggests nearby actual lines; edits themselves always require exact matches. */
function nearestLines(text: string, target: string, limit = 3): { line: number; text: string }[] {
  const needle = target.split("\n").find((line) => line.trim()) ?? target;
  if (!needle.trim()) return [];
  const best: { line: number; text: string; score: number }[] = [];
  let line = 1;
  let start = 0;
  for (;;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const raw = text.slice(start, end);
    if (raw.trim()) {
      const score = lineSimilarity(needle, raw);
      if (score >= 0.45) {
        if (best.length < limit) {
          best.push({ line, text: raw.trim().slice(0, 200), score });
          best.sort((left, right) => left.score - right.score);
        } else if (score > best[0].score) {
          best[0] = { line, text: raw.trim().slice(0, 200), score };
          best.sort((left, right) => left.score - right.score);
        }
      }
    }
    if (newline === -1) break;
    start = newline + 1;
    line += 1;
  }
  return best.sort((left, right) => right.score - left.score).map(({ line: at, text: value }) => ({
    line: at, text: value,
  }));
}

function replaceOnce(text: string, replacement: Replacement, details: Record<string, unknown>): string {
  const expected = replacement.expected_occurrences ?? 1;
  let count = 0;
  let start = 0;
  let index: number;
  while ((index = text.indexOf(replacement.old_text, start)) !== -1 && count <= expected) {
    count += 1;
    start = index + replacement.old_text.length;
  }
  if (count !== expected) {
    throw new ToolError("replace_count", "The exact text occurrence count does not match.", {
      ...details,
      expected,
      found: count,
      found_is_lower_bound: count > expected,
      nearest_lines: nearestLines(text, replacement.old_text),
      already_applied: replacement.new_text !== replacement.old_text &&
        text.includes(replacement.new_text),
    });
  }
  return text.replaceAll(replacement.old_text, () => replacement.new_text);
}

function describePatchFailure(text: string, file: ReturnType<typeof parsePatch>[number], path: string) {
  for (const [index, hunk] of file.hunks.entries()) {
    const oldLines = hunk.lines.filter((line) => !line.startsWith("+"))
      .map((line) => line.slice(1));
    const block = oldLines.join("\n");
    if (block && !text.includes(block)) {
      return {
        path,
        hunk_index: index + 1,
        hunk_header: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
        nearest_lines: nearestLines(text, oldLines.find((line) => line.trim()) ?? block),
      };
    }
  }
  const added = file.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.startsWith("+"))
    .map((line) => line.slice(1))).join("\n");
  return {
    path,
    hunk_index: 1,
    hunk_header: `@@ -${file.hunks[0]?.oldStart ?? 0},${file.hunks[0]?.oldLines ?? 0} +${file.hunks[0]?.newStart ?? 0},${file.hunks[0]?.newLines ?? 0} @@`,
    nearest_lines: nearestLines(text, file.hunks[0]?.lines.find((line) => !line.startsWith("+"))?.slice(1) ?? ""),
    already_applied: Boolean(added.trim()) && text.includes(added),
  };
}

function applyEdit(text: string, op: Extract<Op, { kind: "patch" }>, creating: boolean): string {
  let patch: ReturnType<typeof parsePatch>;
  try {
    patch = parsePatch(op.patch);
  } catch {
    throw new ToolError("invalid_patch", "Use a valid unified diff.");
  }
  if (patch.length !== 1 || !patch[0].hunks.length || patch[0].hunks.length > 32) {
    throw new ToolError("invalid_patch", "Supply one file diff with 1–32 hunks.");
  }
  const file = patch[0];
  const oldNames = [op.path, `a/${op.path}`];
  const newNames = [op.path, `b/${op.path}`];
  if (creating) oldNames.push("/dev/null");
  if ((file.oldFileName && !oldNames.includes(file.oldFileName)) ||
    (file.newFileName && !newNames.includes(file.newFileName))) {
    throw new ToolError("invalid_patch", "Patch header paths must identify the target file.");
  }
  const result = applyPatch(text, file, { fuzzFactor: 0, autoConvertLineEndings: true });
  if (result === false) {
    throw new ToolError("patch_conflict", "Patch context does not match the pinned file.", describePatchFailure(text, file, op.path));
  }
  return result;
}

function ensureText(text: string, path: string): void {
  if (!text.isWellFormed() || text.includes("\0")) {
    throw new ToolError("not_text", "Edited content must be valid UTF-8 text without NUL bytes.", { path });
  }
}

async function verifyTree(
  git: GitHub,
  sha: string,
  expected: { parent?: string; tree?: string; files?: VerifyInput["files"] },
) {
  const commit = await git.commit(sha);
  const snapshot = await git.snapshotFromCommit(commit);
  const parentMatches = expected.parent === undefined ||
    (commit.parents.length === 1 && commit.parents[0].sha === expected.parent);
  const treeMatches = expected.tree === undefined || commit.tree.sha === expected.tree;
  const files = [];
  for (const file of expected.files ?? []) {
    const entry = await snapshot.entry(file.path);
    const actual = entry?.sha ?? null;
    files.push({
      path: file.path, sha: actual, mode: entry?.mode ?? null,
      matches: actual === (file.sha === "absent" ? null : file.sha) &&
        (file.mode === undefined || file.mode === entry?.mode),
    });
  }
  return {
    commit_sha: commit.sha, tree_sha: commit.tree.sha, parent_shas: commit.parents.map((parent) => parent.sha),
    parent_verified: parentMatches, tree_verified: treeMatches,
    files_verified: files.every((file) => file.matches), files,
    verified: commit.sha === sha && parentMatches && treeMatches && files.every((file) => file.matches),
  };
}

export async function verifyCommit(git: GitHub, args: VerifyInput) {
  const tree = await verifyTree(git, args.commit_sha, {
    parent: args.expected_parent_sha, tree: args.expected_tree_sha, files: args.files,
  });
  const head = await git.head(args.branch);
  const reachable = await git.contains(head, args.commit_sha);
  return {
    ...tree, verified: tree.verified && reachable === true, branch: args.branch, head_sha: head,
    branch_contains_commit: reachable, stats: await git.stats(),
  };
}

function countDiffLines(unifiedDiff: string): { added: number; deleted: number } {
  let added = 0;
  let deleted = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deleted += 1;
  }
  return { added, deleted };
}

/**
 * Shared transaction preparation used by BOTH dry_run preview and real atomic commit.
 * Performs real HEAD, Blob SHA, upload content, and edit precondition checks without
 * executing any GitHub write calls.
 */
async function prepareTransaction(git: GitHub, args: CommitInput, upload: UploadReader) {
  const targets = new Set(args.operations.map((op) => op.path));
  for (const path of targets) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (targets.has(parts.slice(0, i).join("/"))) {
        throw new ToolError("overlapping_paths", "A destination cannot also be the parent of another destination.", { path });
      }
    }
  }

  const current = await git.head(args.branch);
  if (current !== args.expected_head_sha) {
    throw new ToolError("head_conflict", "The branch changed. Read its new head before rebuilding the commit.", { head_sha: current });
  }
  const base = await git.snapshot(current);
  const headEntries = new Map<string, Entry | undefined>();
  const headEntry = async (path: string) => {
    if (!headEntries.has(path)) headEntries.set(path, await base.entry(path));
    return headEntries.get(path);
  };
  const originalTexts = new Map<string, string>();
  const staged = new Map<string, Staged>();
  const modified = new Set<string>();
  const finalSizes = new Map<string, number>();
  const recordSize = (path: string, size: number) => {
    finalSizes.set(path, size);
    let total = 0;
    for (const value of finalSizes.values()) total += value;
    if (total > MAX_COMMIT_BYTES) {
      throw new ToolError("commit_size", "New Blob bytes exceed the commit limit.");
    }
  };

  const stateOf = async (path: string): Promise<Staged | undefined> => {
    const existing = staged.get(path);
    if (existing) return existing;
    const entry = await headEntry(path);
    if (!entry) return undefined;
    const file = regular(entry, path);
    return { sha: file.sha, mode: file.mode, deleted: false, size: file.size };
  };

  const textOfState = async (state: Staged, path: string): Promise<string> => {
    if (state.text !== undefined) return state.text;
    if (state.bytes) {
      const text = textOf(state.bytes);
      state.text = text;
      return text;
    }
    const bytes = await git.blobBytes(state.sha, state.size, MAX_BLOB_BYTES);
    state.size = bytes.length;
    const text = textOf(bytes);
    state.text = text;
    if (!originalTexts.has(path)) originalTexts.set(path, text);
    return text;
  };

  for (const [operationIndex, op] of args.operations.entries()) {
    const previous = staged.get(op.path);
    if (previous?.deleted) {
      throw new ToolError("path_deleted", "This path was deleted earlier in the transaction.", {
        path: op.path, operation_index: operationIndex,
      });
    }
    if (previous && !["patch", "replace", "delete"].includes(op.kind)) {
      throw new ToolError("duplicate_path", "Use one create operation per destination path.", {
        path: op.path,
      });
    }
    const state = previous ?? await stateOf(op.path);
    const currentSha = state?.deleted ? null : state?.sha ?? null;
    const modifiedHere = modified.has(op.path);
    const expected = op.expected_blob_sha;
    if (expected === "pending") {
      if (!modifiedHere) {
        throw new ToolError("invalid_operations", 'expected_blob_sha "pending" requires an earlier operation on this path.', {
          path: op.path, operation_index: operationIndex,
        });
      }
    } else if (expected === "absent") {
      if (currentSha !== null) {
        throw new ToolError("blob_conflict", "Destination Blob SHA does not match.", {
          path: op.path, actual_blob_sha: currentSha,
        });
      }
    } else if (currentSha !== expected) {
      throw new ToolError("blob_conflict", "Destination Blob SHA does not match.", {
        path: op.path, actual_blob_sha: currentSha,
      });
    }

    const currentMode = state?.mode ?? "100644";
    if (op.kind === "delete") {
      if (!state) {
        throw new ToolError("file_not_found", "No file at this path in the selected commit.", { path: op.path });
      }
      staged.set(op.path, { ...state, deleted: true });
      finalSizes.delete(op.path);
      modified.add(op.path);
      continue;
    }

    if (op.kind === "copy") {
      let sha: string;
      let mode: RegularMode;
      let size: number | undefined;
      let sourceText: string | undefined;
      let sourceBytes: Uint8Array<ArrayBuffer> | undefined;
      if (op.from_transaction === true) {
        const source = staged.get(op.from_path);
        if (!source || source.deleted || !modified.has(op.from_path)) {
          throw new ToolError("source_not_staged", "from_transaction copy requires an earlier operation on from_path.", {
            path: op.path, from_path: op.from_path,
          });
        }
        sha = source.sha;
        mode = source.mode;
        size = source.size;
        sourceText = source.text;
        sourceBytes = source.bytes;
      } else {
        const ref = op.from_commit_sha ?? current;
        const snapshot = ref === current ? base : await git.snapshot(ref);
        const source = regular(await snapshot.entry(op.from_path), op.from_path);
        if (source.sha !== op.from_blob_sha) {
          throw new ToolError("source_conflict", "The copy source Blob SHA does not match.", {
            path: op.from_path, actual_blob_sha: source.sha,
          });
        }
        sha = source.sha;
        mode = source.mode;
        size = source.size;
      }
      staged.set(op.path, {
        sha, mode, deleted: false, size,
        ...(sourceText !== undefined ? { text: sourceText } : {}),
        ...(sourceBytes !== undefined ? { bytes: sourceBytes } : {}),
      });
      finalSizes.delete(op.path);
      modified.add(op.path);
      continue;
    }

    if (op.kind === "blob") {
      staged.set(op.path, {
        sha: op.blob_sha, mode: op.mode ?? currentMode, deleted: false,
      });
      finalSizes.delete(op.path);
      modified.add(op.path);
      continue;
    }

    if (op.kind === "upload") {
      const bytes = await upload(op.upload_id);
      if (bytes.length > MAX_BLOB_BYTES) {
        throw new ToolError("blob_size", "File exceeds the Blob size limit.", { path: op.path });
      }
      const sha = await gitBlobSha(bytes);
      recordSize(op.path, bytes.length);
      let text: string | undefined;
      try {
        text = textOf(bytes);
      } catch {
        text = undefined;
      }
      staged.set(op.path, {
        sha, mode: op.mode ?? currentMode, deleted: false, size: bytes.length, bytes, text,
      });
      modified.add(op.path);
      continue;
    }

    const creating = !state && op.kind === "patch";
    if (!state && !creating) {
      throw new ToolError("file_not_found", "No file at this path in the selected commit.", { path: op.path });
    }
    let text: string;
    if (creating) {
      text = "";
      if (!originalTexts.has(op.path)) originalTexts.set(op.path, "");
    } else {
      text = await textOfState(state!, op.path);
    }

    if (op.kind === "patch") {
      text = applyEdit(text, op, creating);
    } else {
      const replacements: Replacement[] = op.replacements ?? [{
        old_text: op.old_text!,
        new_text: op.new_text!,
        expected_occurrences: op.expected_occurrences,
      }];
      for (const [replacementIndex, replacement] of replacements.entries()) {
        text = replaceOnce(text, replacement, {
          path: op.path,
          operation_index: operationIndex,
          ...(op.replacements ? { replacement_index: replacementIndex } : {}),
        });
      }
    }
    ensureText(text, op.path);
    const bytes = utf8.encode(text);
    if (bytes.length > MAX_BLOB_BYTES) {
      throw new ToolError("blob_size", "Edited file exceeds the Blob size limit.", { path: op.path });
    }
    const sha = await gitBlobSha(bytes);
    recordSize(op.path, bytes.length);
    staged.set(op.path, {
      sha, mode: currentMode, deleted: false, size: bytes.length, text,
    });
    modified.add(op.path);
  }

  const change: TreeEntryInput[] = [];
  for (const [path, state] of staged) {
    if (state.deleted) {
      if (!await headEntry(path)) continue;
      change.push({ path, type: "blob", mode: state.mode, sha: null });
      continue;
    }
    const entry = await headEntry(path);
    const old = entry ? regular(entry, path) : undefined;
    if (old?.sha === state.sha && old.mode === state.mode) continue;
    change.push({ path, type: "blob", mode: state.mode, sha: state.sha });
  }
  if (!change.length) {
    throw new ToolError("no_changes", "The requested operations leave the checked files unchanged.");
  }

  return { current, base, headEntry, originalTexts, staged, change };
}

/** Git Database blob/tree/commit assembly adapted from nemolize/remote-mcp-github,
 * src/tools/files.ts (MIT). The branch publication uses GitHub's exact beforeOid.
 */
export async function commitFiles(
  git: GitHub,
  args: CommitInput,
  upload: UploadReader,
  options?: { expectedBlobShas?: Record<string, string> },
) {
  const { current, base, headEntry, originalTexts, staged, change } = await prepareTransaction(git, args, upload);

  // Pre-publish Blob SHA integrity gate: verify prepared transaction matches expected
  // bytes BEFORE any dry_run return or remote GitHub object creation / branch publish.
  if (options?.expectedBlobShas) {
    for (const [expectedPath, expectedSha] of Object.entries(options.expectedBlobShas)) {
      const state = staged.get(expectedPath);
      const actualSha = !state || state.deleted ? null : state.sha;
      if (actualSha !== expectedSha) {
        throw new ToolError(
          "blob_sha_mismatch",
          "The transaction produced a different Blob than expected; nothing was written.",
          {
            path: expectedPath,
            expected_new_blob_sha: expectedSha,
            actual_new_blob_sha: actualSha,
            dry_run: args.dry_run === true,
          },
        );
      }
    }
  }

  // V2.2 dry_run: zero GitHub writes, zero upload consumption, jsdiff unified diff preview.
  if (args.dry_run === true) {
    let remainingDiffBytes = DRY_RUN_DIFF_MAX_BYTES;
    let diffTruncated = false;
    const files = [];
    for (const item of change) {
      const entry = await headEntry(item.path);
      const old = entry ? regular(entry, item.path) : undefined;
      const state = staged.get(item.path)!;
      const action = state.deleted ? "delete" : old ? "modify" : "create";
      let diffText: string | null = null;
      let addedLines = 0;
      let deletedLines = 0;
      let fileDiffTruncated = false;

      if (!state.deleted && state.text !== undefined) {
        const oldText = originalTexts.get(item.path) ?? (old ? undefined : "");
        if (oldText !== undefined) {
          const fullPatch = createTwoFilesPatch(
            old ? `a/${item.path}` : "/dev/null",
            `b/${item.path}`,
            oldText,
            state.text,
            "",
            "",
            { context: 3 },
          );
          const counts = countDiffLines(fullPatch);
          addedLines = counts.added;
          deletedLines = counts.deleted;
          if (fullPatch.length <= remainingDiffBytes) {
            diffText = fullPatch;
            remainingDiffBytes -= fullPatch.length;
          } else if (remainingDiffBytes > 256) {
            diffText = fullPatch.slice(0, remainingDiffBytes) + "\n... [diff truncated]";
            remainingDiffBytes = 0;
            fileDiffTruncated = true;
            diffTruncated = true;
          } else {
            diffText = null;
            fileDiffTruncated = true;
            diffTruncated = true;
          }
        }
      }
      files.push({
        path: item.path,
        action,
        old_blob_sha: old?.sha ?? null,
        new_blob_sha: state.deleted ? null : state.sha,
        mode: item.mode,
        added_lines: addedLines,
        deleted_lines: deletedLines,
        diff: diffText,
        diff_truncated: fileDiffTruncated,
      });
    }
    return {
      dry_run: true,
      branch: args.branch,
      head_sha: current,
      message: args.message,
      github_writes: 0,
      files_changed: files.length,
      files,
      preview_truncated: diffTruncated,
      stats: await git.stats(),
    };
  }

  const pending = new Map<string, { bytes: Uint8Array<ArrayBuffer>; text?: string }>();
  for (const [path, state] of staged) {
    if (state.deleted) continue;
    const entry = await headEntry(path);
    const old = entry ? regular(entry, path) : undefined;
    if (old?.sha === state.sha) continue;
    if (!state.bytes && state.text === undefined) continue;
    const bytes = state.bytes ?? utf8.encode(state.text!);
    let text = state.text;
    if (text === undefined) {
      try {
        text = textOf(bytes);
      } catch {
        text = undefined;
      }
    }
    if (!pending.has(state.sha)) pending.set(state.sha, { bytes, text });
  }

  const { node_id } = await git.metadata();
  const inline = new Map<string, string>();
  const uploads = new Map<string, Uint8Array<ArrayBuffer>>();
  let inlineBytes = 0;
  for (const [sha, item] of pending) {
    if (item.text !== undefined && inlineBytes + item.bytes.length <= INLINE_TREE_BYTES) {
      inline.set(sha, item.text);
      inlineBytes += item.bytes.length;
    } else {
      uploads.set(sha, item.bytes);
    }
  }
  const parallel = pLimit(4);
  await Promise.all([...uploads].map(([sha, bytes]) => parallel(() => git.createBlob(bytes, sha))));
  let blobsUploaded = uploads.size;

  const treeEntries = (withContent: boolean): TreeEntryInput[] => change.map((item) => {
    const sha = item.sha;
    if (sha === null || sha === undefined) return item;
    const content = withContent ? inline.get(sha) : undefined;
    return content === undefined
      ? item
      : { path: item.path, type: "blob", mode: item.mode, content };
  });
  let treeSha: string;
  let inlineBlobs = inline.size;
  try {
    treeSha = await git.createTree(base.tree, treeEntries(true));
  } catch (error) {
    const status = githubStatus(error);
    if (!inline.size || status === undefined || ![400, 404, 422].includes(status)) throw error;
    await Promise.all([...inline].map(([sha, text]) =>
      parallel(() => git.createBlob(utf8.encode(text), sha))));
    blobsUploaded += inline.size;
    inlineBlobs = 0;
    treeSha = await git.createTree(base.tree, treeEntries(false));
  }

  const commitSha = await git.createCommitFromTree(current, args.message, treeSha);
  const candidate = { commit_sha: commitSha, tree_sha: treeSha, parent_sha: current, branch: args.branch };
  const expected = {
    parent: current, tree: treeSha,
    files: change.map(({ path, sha, mode }) => ({ path, sha: sha ?? ("absent" as const), ...(sha ? { mode } : {}) })),
  };
  const verification = await verifyTree(git, commitSha, expected);
  if (!verification.verified) {
    throw new ToolError("verification_failed", "The candidate commit does not match the proposed change.", candidate);
  }

  const stats = async () => ({
    ...(await git.stats()),
    blobs_uploaded: blobsUploaded,
    inline_blobs: inlineBlobs,
  });

  let recoveryAttempts = 0;
  try {
    await git.publish(node_id, args.branch, current, commitSha);
  } catch (error) {
    const status = githubStatus(error);
    const rejected = (status !== undefined && status >= 400 && status < 500 && status !== 408) ||
      (typeof error === "object" && error !== null && "errors" in error && Array.isArray(error.errors));
    for (let attempt = 0; attempt < 2; attempt++) {
      recoveryAttempts += 1;
      try {
        const head = await git.head(args.branch);
        const reachable = await git.contains(head, commitSha);
        if (reachable === true) {
          return {
            ...candidate, publication: "confirmed", verification, head_sha: head,
            branch_contains_commit: true, recovery_attempts: recoveryAttempts, stats: await stats(),
          };
        }
        if (rejected && (head === current || reachable === false)) {
          throw new ToolError(head === current ? "publish_rejected" : "head_conflict",
            "GitHub rejected the branch update.", { ...candidate, head_sha: head, ...githubDiagnostics(error) });
        }
      } catch (recoveryError) {
        if (recoveryError instanceof ToolError &&
          ["publish_rejected", "head_conflict"].includes(recoveryError.code)) {
          throw recoveryError;
        }
      }
    }
    throw new ToolError("publication_unknown", "Check the candidate SHA with v2_verify_commit before retrying.", {
      ...candidate, recovery_attempts: recoveryAttempts, ...githubDiagnostics(error),
    });
  }

  try {
    const published = await git.commitFresh(commitSha);
    const head = await git.head(args.branch);
    const reachable = await git.contains(head, commitSha);
    const verified = published.sha === commitSha && published.tree.sha === treeSha &&
      published.parents.length === 1 && published.parents[0].sha === current && reachable === true;
    return {
      ...candidate, publication: "confirmed", verification: { ...verification, verified },
      head_sha: head, branch_contains_commit: reachable,
      recovery_attempts: recoveryAttempts, stats: await stats(),
    };
  } catch (error) {
    return {
      ...candidate, publication: "confirmed",
      verification: { ...verification, verified: false },
      verification_hint: "Run v2_verify_commit with the returned commit, parent and tree SHAs.",
      verification_error: githubDiagnostics(error),
      recovery_attempts: recoveryAttempts, stats: await stats(),
    };
  }
}
