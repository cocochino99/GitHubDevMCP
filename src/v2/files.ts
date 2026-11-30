import pLimit from "p-limit";
import { ToolError } from "./errors";
import { textOf } from "./bytes";
import { GitHub, regular, type RegularMode } from "./github";
import {
  MAX_CONTEXT_LINES,
  MAX_LIST_ENTRIES,
  MAX_RANGE_TOTAL_BYTES,
  MAX_SEARCH_BYTES,
  MAX_SEARCH_FILES,
  MAX_SEARCH_TEXT_BYTES,
  SEARCH_INSPECT_LIMIT,
  SEARCH_OMITTED_LIMIT,
  SEARCH_PAGE_BYTES,
} from "./limits";
import type { z } from "zod";
import type { readInput, searchInput } from "./schema";

function continuationByte(value: number | undefined): boolean {
  return value !== undefined && (value & 0xc0) === 0x80;
}

function formatNumbered(text: string, startLine: number): string {
  const lines = text.split("\n");
  // Avoid adding a trailing phantom line number when text ends with \n.
  const hasTrailingNl = text.endsWith("\n");
  const count = hasTrailingNl ? lines.length - 1 : lines.length;
  const width = String(startLine + Math.max(0, count - 1)).length;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = lines[i].endsWith("\r") ? lines[i].slice(0, -1) : lines[i];
    out.push(`${String(startLine + i).padStart(width, " ")}| ${raw}`);
  }
  return out.join("\n");
}

function buildLineByteOffsets(bytes: Uint8Array): number[] {
  if (bytes.length === 0) return [];
  const starts: number[] = [0];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 && i + 1 < bytes.length) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export async function readFile(git: GitHub, args: z.infer<typeof readInput>) {
  const snapshot = await git.snapshot(args.ref);
  const file = regular(await snapshot.entry(args.path), args.path);
  const bytes = await git.blob(file.sha, file.size);
  textOf(bytes);

  // V2.2 multi-range read: single Blob fetch, shared line-offset index, preserves raw source.
  if (args.ranges && args.ranges.length > 0) {
    const starts = buildLineByteOffsets(bytes);
    const totalLines = starts.length;
    let totalRangeBytes = 0;
    const ranges = args.ranges.map((req) => {
      if (req.start_line > totalLines) {
        throw new ToolError("invalid_line", "Requested start_line is beyond the end of the file.", {
          start_line: req.start_line,
          total_lines: totalLines,
        });
      }
      const clampedEnd = Math.min(req.end_line, totalLines);
      const startByte = starts[req.start_line - 1];
      const endByte = clampedEnd < totalLines ? starts[clampedEnd] : bytes.length;
      const sliceBytes = endByte - startByte;
      if (totalRangeBytes + sliceBytes > MAX_RANGE_TOTAL_BYTES) {
        throw new ToolError(
          "range_bytes_exceeded",
          `Combined range bytes exceed the ${MAX_RANGE_TOTAL_BYTES} byte limit. Request fewer or narrower ranges.`,
          { limit: MAX_RANGE_TOTAL_BYTES },
        );
      }
      totalRangeBytes += sliceBytes;
      const rawText = textOf(bytes.subarray(startByte, endByte));
      return {
        start_line: req.start_line,
        end_line: clampedEnd,
        byte_offset: startByte,
        end_byte_offset: endByte,
        text: rawText,
        ...(args.with_line_numbers ? { numbered_text: formatNumbered(rawText, req.start_line) } : {}),
      };
    });
    return {
      path: args.path,
      commit_sha: snapshot.commit,
      blob_sha: file.sha,
      mode: file.mode,
      total_bytes: bytes.length,
      total_lines: totalLines,
      ranges,
      stats: await git.stats(),
    };
  }

  let offset = args.byte_offset ?? 0;
  if (offset > bytes.length || continuationByte(bytes[offset])) {
    throw new ToolError("invalid_offset", "Use a byte offset at the start of a UTF-8 character within the file.");
  }
  let line = 1;
  for (let i = 0; i < (args.start_line ? bytes.length : offset); i++) {
    if (args.start_line === line) break;
    if (bytes[i] === 10) {
      line++;
      if (args.start_line) offset = i + 1;
    }
  }
  if (args.start_line && line !== args.start_line) {
    throw new ToolError("invalid_line", "Requested line is beyond the end of the file.");
  }

  let end = Math.min(bytes.length, offset + (args.max_bytes ?? 8192));
  while (continuationByte(bytes[end])) end--;
  let endLine = line;
  for (let i = offset; i < end; i++) {
    if (bytes[i] === 10 && ++endLine - line === (args.max_lines ?? 80)) {
      end = i + 1;
      break;
    }
  }
  const text = textOf(bytes.subarray(offset, end));
  const totalLines = buildLineByteOffsets(bytes).length;
  return {
    path: args.path, commit_sha: snapshot.commit, blob_sha: file.sha, mode: file.mode,
    total_bytes: bytes.length, total_lines: totalLines,
    start_line: line, byte_offset: offset, end_byte_offset: end, text,
    ...(args.with_line_numbers ? { numbered_text: formatNumbered(text, line) } : {}),
    next_byte_offset: end < bytes.length ? end : null, stats: await git.stats(),
  };
}

type Candidate = { path: string; sha: string; mode: RegularMode; size: number };
type Omitted = { path: string; reason: string; status?: number };
type SelectionOptions = { segmentExclusions: boolean; nameExclusions: boolean };

const EXCLUDED_SEGMENTS = new Set([
  "node_modules", "bower_components", "dist", "build", "out", "target", "coverage",
  ".next", ".nuxt", ".output", ".venv", "venv", "virtualenv", "__pycache__", ".tox",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", ".gradle", ".yarn", ".pnpm-store",
  ".cache", "pods", "deriveddata",
]);

const EXCLUDED_NAMES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
  "cargo.lock", "poetry.lock", "pipfile.lock", "composer.lock", "gemfile.lock", "go.sum",
]);

const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "tif", "tiff", "psd",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "mp4", "m4a", "wav", "ogg", "webm", "mov", "avi", "flac",
  "zip", "gz", "tgz", "7z", "rar", "xz", "bz2", "zst", "tar",
  "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "exe", "dll", "so", "dylib", "a", "lib", "class", "jar", "war", "pyc", "pyo", "o", "obj",
  "bin", "dat", "db", "sqlite", "sqlite3", "wasm", "parquet", "avro", "arrow",
  "pickle", "pkl", "npy", "npz", "pt", "onnx", "safetensors",
]);

function isExcludedPath(path: string): boolean {
  return path.split("/").some((segment) => EXCLUDED_SEGMENTS.has(segment.toLowerCase()));
}

function isExcludedName(path: string): boolean {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  return EXCLUDED_NAMES.has(name) || name.includes(".min.") || name.endsWith(".map");
}

function hasBinaryExtension(path: string): boolean {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 && BINARY_EXTENSIONS.has(name.slice(dot + 1));
}

function prefilter(candidate: Candidate, options: SelectionOptions): string | undefined {
  if (options.segmentExclusions && isExcludedPath(candidate.path)) return "excluded_path";
  if (options.nameExclusions && isExcludedName(candidate.path)) return "excluded_name";
  if (hasBinaryExtension(candidate.path)) return "binary";
  if (candidate.size > MAX_SEARCH_BYTES) return "file_size";
  return undefined;
}

export type ContextHunk = {
  start_line: number;
  end_line: number;
  match_lines: number[];
  lines: { line: number; text: string; is_match: boolean }[];
};

/**
 * Single-pass multi-needle scanner with ripgrep-style context window merging.
 * Handles adjacent/overlapping context windows, file boundaries, Unicode, and CRLF.
 */
export function scanTextMulti(
  text: string,
  needles: string[],
  caseSensitive: boolean,
  contextLines: number,
) {
  const uniqueNeedles = [...new Set(needles)];
  const targets = uniqueNeedles.map((n) => (caseSensitive ? n : n.toLowerCase()));
  const rawLines = text.split("\n");
  const lines = rawLines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));

  const snippets: { line: number; column: number; text: string; needle?: string }[] = [];
  const perNeedleCounts: Record<string, number> = {};
  for (const n of uniqueNeedles) perNeedleCounts[n] = 0;

  const matchedLineNumbers: number[] = [];
  let matched = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const haystack = caseSensitive ? raw : raw.toLowerCase();
    let lineMatched = false;
    for (let t = 0; t < targets.length; t++) {
      const target = targets[t];
      const at = haystack.indexOf(target);
      if (at !== -1) {
        const needle = uniqueNeedles[t];
        perNeedleCounts[needle] += 1;
        if (!lineMatched) {
          lineMatched = true;
          matched += 1;
          matchedLineNumbers.push(i + 1);
        }
        if (snippets.length < (uniqueNeedles.length > 1 ? 8 : 3)) {
          const from = Math.max(0, at - 50);
          snippets.push({
            line: i + 1,
            column: at + 1,
            text: raw.slice(from, from + 260).toWellFormed(),
            ...(uniqueNeedles.length > 1 ? { needle } : {}),
          });
        }
      }
    }
  }

  let contextHunks: ContextHunk[] | undefined;
  if (contextLines > 0 && matchedLineNumbers.length > 0) {
    const clampedCtx = Math.min(contextLines, MAX_CONTEXT_LINES);
    const merged: { start: number; end: number; matches: number[] }[] = [];
    for (const lineNum of matchedLineNumbers) {
      const start = Math.max(1, lineNum - clampedCtx);
      const end = Math.min(lines.length, lineNum + clampedCtx);
      const prev = merged.at(-1);
      if (prev && start <= prev.end + 1) {
        prev.end = Math.max(prev.end, end);
        prev.matches.push(lineNum);
      } else {
        merged.push({ start, end, matches: [lineNum] });
      }
    }
    contextHunks = merged.slice(0, 6).map((hunk) => {
      const matchSet = new Set(hunk.matches);
      const hunkLines: { line: number; text: string; is_match: boolean }[] = [];
      for (let ln = hunk.start; ln <= hunk.end; ln++) {
        hunkLines.push({
          line: ln,
          text: (lines[ln - 1] ?? "").slice(0, 260).toWellFormed(),
          is_match: matchSet.has(ln),
        });
      }
      return {
        start_line: hunk.start,
        end_line: hunk.end,
        match_lines: hunk.matches,
        lines: hunkLines,
      };
    });
  }

  return { matched, snippets, perNeedleCounts, contextHunks };
}

export async function searchRepository(git: GitHub, args: z.infer<typeof searchInput>) {
  const snapshot = await git.snapshot(args.ref);
  const directory = args.directory ? await snapshot.entry(args.directory) : undefined;
  if (args.directory && (directory?.type !== "tree" || !directory.sha)) {
    throw new ToolError("directory_not_found", "The selected directory does not exist in this commit.");
  }
  const treeSha = directory?.sha ?? snapshot.tree;
  const wantRecursive = args.list_only === true ? args.recursive !== false : true;
  let effectiveRecursive = wantRecursive;
  let fallbackNonRecursive = false;
  let fallbackReason: string | undefined;
  let entries: Awaited<ReturnType<GitHub["tree"]>>;
  const prefix = args.directory ? `${args.directory}/` : "";
  try {
    entries = await git.tree(treeSha, wantRecursive);
  } catch (error) {
    if (
      args.list_only === true &&
      wantRecursive &&
      error instanceof ToolError &&
      (error.code === "tree_too_large" || error.code === "tree_truncated")
    ) {
      const directEntries = await git.tree(treeSha, false);
      if (args.suffix) {
        const directDirectories = directEntries
          .filter((entry) => entry.type === "tree" && entry.path)
          .map((entry) => prefix + entry.path!)
          .sort()
          .slice(0, 50);
        throw new ToolError(
          error.code,
          "Recursive tree exceeds size limit; cannot silently apply suffix filter non-recursively. Pass directory=<subdir> from direct_directories or call list_only=true with recursive=false.",
          {
            ...error.details,
            directory: args.directory ?? null,
            suffix: args.suffix,
            direct_directories: directDirectories,
          },
        );
      }
      entries = directEntries;
      effectiveRecursive = false;
      fallbackNonRecursive = true;
      fallbackReason = error.code;
    } else {
      throw error;
    }
  }
  const explicitDirectory = args.directory ? isExcludedPath(args.directory) : false;
  const explicitName = args.suffix ? isExcludedName(`file${args.suffix}`) : false;
  const options: SelectionOptions = {
    segmentExclusions: args.include_excluded !== true && !explicitDirectory,
    nameExclusions: args.include_excluded !== true && !explicitDirectory && !explicitName,
  };

  // V2.2/V3.0.1 list_only: Git Tree metadata only, ZERO Blob downloads.
  if (args.list_only === true) {
    const maxEntries = Math.min(args.max_files ?? 100, MAX_LIST_ENTRIES);
    const sorted = entries
      .flatMap((entry) => {
        if (!entry.path || !entry.sha || (entry.type !== "blob" && entry.type !== "tree")) return [];
        const fullPath = prefix + entry.path;
        // When suffix is specified, return only matching files; directory entries must not consume page budget.
        if (args.suffix && (entry.type !== "blob" || !fullPath.endsWith(args.suffix))) return [];
        if (args.after_path && fullPath <= args.after_path) return [];
        return [{
          path: fullPath,
          type: entry.type as "blob" | "tree",
          sha: entry.sha,
          mode: entry.mode ?? (entry.type === "tree" ? "040000" : "100644"),
          ...(entry.size !== undefined ? { size: entry.size } : {}),
        }];
      })
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const items: typeof sorted = [];
    const omitted: Omitted[] = [];
    let omittedTotal = 0;
    let cursor: string | null = null;
    let index = 0;
    for (; index < sorted.length; index++) {
      if (items.length >= maxEntries) break;
      const item = sorted[index];
      cursor = item.path;
      if (options.segmentExclusions && isExcludedPath(item.path)) {
        omittedTotal += 1;
        if (omitted.length < SEARCH_OMITTED_LIMIT) omitted.push({ path: item.path, reason: "excluded_path" });
        continue;
      }
      if (item.type === "blob" && options.nameExclusions && isExcludedName(item.path)) {
        omittedTotal += 1;
        if (omitted.length < SEARCH_OMITTED_LIMIT) omitted.push({ path: item.path, reason: "excluded_name" });
        continue;
      }
      items.push(item);
    }
    const more = index < sorted.length;
    if (!more) cursor = null;

    return {
      commit_sha: snapshot.commit,
      list_only: true,
      recursive: effectiveRecursive,
      ...(fallbackNonRecursive
        ? {
          fallback_non_recursive: true,
          fallback_reason: fallbackReason,
          notice: "Recursive tree exceeded limit; returned direct children only. Pass directory=<subdir> to traverse deeper.",
        }
        : {}),
      filtered: options.segmentExclusions || options.nameExclusions || Boolean(args.suffix),
      entries: items,
      omitted,
      omitted_total: omittedTotal,
      has_more: more,
      next_after_path: cursor,
      stats: await git.stats(),
    };
  }

  const maxFiles = Math.min(args.max_files ?? 12, MAX_SEARCH_FILES);
  const needles = args.needles && args.needles.length > 0 ? args.needles : [args.needle!];
  const contextLines = args.context_lines ?? 0;

  const candidates: Candidate[] = entries
    .flatMap((entry) => {
      if (!entry.path || entry.type !== "blob" || !entry.sha || entry.size === undefined) return [];
      const mode = entry.mode;
      if (mode !== "100644" && mode !== "100755") return [];
      const regularMode: RegularMode = mode === "100755" ? "100755" : "100644";
      const path = prefix + entry.path;
      if (args.suffix && !path.endsWith(args.suffix)) return [];
      if (args.after_path && path <= args.after_path) return [];
      return [{ path, sha: entry.sha, mode: regularMode, size: entry.size }];
    })
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

  const selected: Candidate[] = [];
  const omitted: Omitted[] = [];
  let omittedTotal = 0;
  let inspected = 0;
  let bytes = 0;
  let cursor: string | null = null;
  let limitedBy: "files" | "bytes" | "inspect" | null = null;
  let index = 0;
  for (; index < candidates.length; index++) {
    if (selected.length >= maxFiles) {
      limitedBy = "files";
      break;
    }
    if (inspected >= SEARCH_INSPECT_LIMIT) {
      limitedBy = "inspect";
      break;
    }
    const candidate = candidates[index];
    const reason = prefilter(candidate, options);
    if (!reason && bytes > 0 && bytes + candidate.size > SEARCH_PAGE_BYTES) {
      limitedBy = "bytes";
      break;
    }
    inspected += 1;
    cursor = candidate.path;
    if (reason) {
      omittedTotal += 1;
      if (omitted.length < SEARCH_OMITTED_LIMIT) omitted.push({ path: candidate.path, reason });
      continue;
    }
    selected.push(candidate);
    bytes += candidate.size;
  }
  const more = index < candidates.length;
  if (!more) cursor = null;

  const texts = new Map<string, string>();
  const failures = new Map<string, { reason: string; status?: number }>();
  const unique = new Map<string, Candidate>();
  for (const candidate of selected) {
    if (!unique.has(candidate.sha)) unique.set(candidate.sha, candidate);
  }
  const small = [...unique.values()].filter((candidate) => candidate.size <= MAX_SEARCH_TEXT_BYTES);
  const large = [...unique.values()].filter((candidate) => candidate.size > MAX_SEARCH_TEXT_BYTES);

  if (small.length) {
    const batched = await git.blobTexts(snapshot.commit, small);
    const fallback: Candidate[] = [];
    for (const candidate of small) {
      const outcome = batched.get(candidate.sha);
      if (outcome?.ok) {
        texts.set(candidate.sha, outcome.text);
      } else if (outcome?.reason === "binary") {
        failures.set(candidate.sha, { reason: "not_text" });
      } else if (outcome?.reason === "integrity") {
        failures.set(candidate.sha, { reason: "integrity" });
      } else {
        fallback.push(candidate);
      }
    }
    const rest = pLimit(6);
    await Promise.all(fallback.map((candidate) => rest(async () => {
      try {
        texts.set(candidate.sha, textOf(await git.blob(candidate.sha, candidate.size, MAX_SEARCH_BYTES)));
      } catch (error) {
        if (error instanceof ToolError && error.code === "not_text") {
          failures.set(candidate.sha, { reason: "not_text" });
        } else if (error instanceof ToolError && error.code === "request_limit") {
          failures.set(candidate.sha, { reason: "request_limit" });
        } else {
          failures.set(candidate.sha, {
            reason: "fetch_error",
            status: typeof error === "object" && error && "status" in error && typeof error.status === "number"
              ? error.status : undefined,
          });
        }
      }
    })));
  }

  if (large.length) {
    const rest = pLimit(4);
    await Promise.all(large.map((candidate) => rest(async () => {
      try {
        texts.set(candidate.sha, textOf(await git.blob(candidate.sha, candidate.size, MAX_SEARCH_BYTES)));
      } catch (error) {
        if (error instanceof ToolError && error.code === "not_text") {
          failures.set(candidate.sha, { reason: "not_text" });
        } else if (error instanceof ToolError && error.code === "request_limit") {
          failures.set(candidate.sha, { reason: "request_limit" });
        } else {
          failures.set(candidate.sha, {
            reason: "fetch_error",
            status: typeof error === "object" && error && "status" in error && typeof error.status === "number"
              ? error.status : undefined,
          });
        }
      }
    })));
  }

  const matches: {
    path: string;
    blob_sha: string;
    matched_lines: number;
    snippets: { line: number; column: number; text: string; needle?: string }[];
    needle_counts?: Record<string, number>;
    context_hunks?: ContextHunk[];
  }[] = [];
  const totalNeedleCounts: Record<string, number> = {};
  for (const n of new Set(needles)) totalNeedleCounts[n] = 0;

  let scanned = 0;
  for (const candidate of selected) {
    const text = texts.get(candidate.sha);
    if (text === undefined) {
      const failure = failures.get(candidate.sha) ?? { reason: "fetch_error" };
      omittedTotal += 1;
      if (omitted.length < SEARCH_OMITTED_LIMIT) {
        omitted.push({ path: candidate.path, reason: failure.reason, ...(failure.status ? { status: failure.status } : {}) });
      }
      continue;
    }
    scanned += 1;
    const found = scanTextMulti(text, needles, args.case_sensitive !== false, contextLines);
    if (found.matched) {
      for (const [k, v] of Object.entries(found.perNeedleCounts)) {
        totalNeedleCounts[k] = (totalNeedleCounts[k] ?? 0) + v;
      }
      matches.push({
        path: candidate.path,
        blob_sha: candidate.sha,
        matched_lines: found.matched,
        snippets: found.snippets,
        ...(args.needles ? { needle_counts: found.perNeedleCounts } : {}),
        ...(found.contextHunks ? { context_hunks: found.contextHunks } : {}),
      });
    }
  }

  return {
    commit_sha: snapshot.commit, inspected_files: inspected, searched_text_files: scanned, matches, omitted,
    omitted_total: omittedTotal, scanned_bytes: bytes, page_limited_by: limitedBy, next_after_path: cursor,
    ...(args.needles ? { needle_totals: totalNeedleCounts } : {}),
    stats: await git.stats(),
  };
}
