/**
 * V3.0 File Outline & Syntax-Aware Symbol Navigation.
 *
 * Distinguishes strictly between:
 * 1. syntax_definition — Confirmed declaration/definition nodes.
 * 2. static_import — Statically extractable import/use/export edges.
 * 3. heuristic_candidate_reference — Name/scope/call-shape inferred candidate references.
 * 4. semantic_verified — NEVER claimed without a language-specific semantic indexer.
 */
import pLimit from "p-limit";
import { textOf } from "../v2/bytes";
import { ToolError } from "../v2/errors";
import { GitHub, regular } from "../v2/github";
import {
  MAX_SEARCH_TEXT_BYTES,
  SEARCH_OMITTED_LIMIT,
  V3_MAX_NAVIGATE_FILES,
  V3_MAX_OUTLINE_BYTES,
  V3_PAGE_PARSE_BYTES,
} from "../v2/limits";
import { getCachedOutline, loadCachedOutline } from "./index-cache";
import { extractFileOutline, findIdentifierCandidates } from "./parser";
import { detectLanguage } from "./queries";
import type {
  DynamicUncertaintyNotice,
  FileOutline,
  ImportEdge,
  SupportedLanguage,
  SymbolInfo,
  SymbolReferenceCandidate,
} from "./types";

function enclosingScopeAtLine(symbols: SymbolInfo[], line: number): string | null {
  let best: SymbolInfo | null = null;
  for (const sym of symbols) {
    if (sym.enclosing_range.start.line <= line && line <= sym.enclosing_range.end.line) {
      if (!best || sym.nesting_depth >= best.nesting_depth) {
        best = sym;
      }
    }
  }
  return best ? best.id : null;
}

function buildDynamicUncertainty(languages: Set<SupportedLanguage>): DynamicUncertaintyNotice[] {
  const notices: DynamicUncertaintyNotice[] = [];
  if (languages.has("python")) {
    notices.push({
      language: "python",
      reason: "Python supports dynamic attribute dispatch, getattr/setattr, metaclasses, monkey-patching, and runtime dependency injection; candidate references are lexical/syntactic heuristics, not a complete call graph.",
      affected_patterns: ["getattr/setattr", "dynamic imports (importlib)", "monkey-patching", "decorator-injected callables"],
    });
  }
  if (languages.has("javascript") || languages.has("jsx") || languages.has("typescript") || languages.has("tsx")) {
    notices.push({
      language: languages.has("typescript") ? "typescript" : "javascript",
      reason: "JS/TS dynamic property access (obj[key]), Proxy traps, and duck-typed method calls cannot be statically resolved without a full type checker.",
      affected_patterns: ["computed property access obj[key]", "Proxy/Reflect", "dynamic import()"],
    });
  }
  if (languages.has("rust")) {
    notices.push({
      language: "rust",
      reason: "Rust macro expansion (macro_rules!/proc-macro) and trait-object dynamic dispatch (dyn Trait) are not expanded by syntax-only analysis.",
      affected_patterns: ["macro_rules! expansions", "proc-macros", "dyn Trait dispatch"],
    });
  }
  return notices;
}

export async function outlineFile(
  git: GitHub,
  args: {
    path: string;
    ref?: string;
    include_imports?: boolean;
    include_exports?: boolean;
    include_diagnostics?: boolean;
    compact_imports?: boolean;
    max_symbols?: number;
  },
): Promise<FileOutline & { stats: Awaited<ReturnType<GitHub["stats"]>> }> {
  const language = detectLanguage(args.path);
  if (!language) {
    throw new ToolError(
      "unsupported_language",
      "v3_code_outline currently supports Python (.py/.pyi), TypeScript/TSX (.ts/.mts/.cts/.tsx), JavaScript/JSX (.js/.mjs/.cjs/.jsx), and Rust (.rs).",
      { path: args.path },
    );
  }
  const snapshot = await git.snapshot(args.ref);
  const file = regular(await snapshot.entry(args.path), args.path);
  if (file.size !== undefined && file.size > V3_MAX_OUTLINE_BYTES) {
    throw new ToolError(
      "file_too_large_for_outline",
      `File exceeds the ${V3_MAX_OUTLINE_BYTES} byte structural outline limit. Use v2_read_file for bounded pagination.`,
      { path: args.path, size: file.size, limit: V3_MAX_OUTLINE_BYTES },
    );
  }

  const cache = await git.getCache();
  const cached = await loadCachedOutline(
    cache,
    git.getRepoKey(),
    file.sha,
    language,
    "tree_sitter_wasm",
    async () => {
      const bytes = await git.blob(file.sha, file.size, V3_MAX_OUTLINE_BYTES);
      const text = textOf(bytes);
      return extractFileOutline({
        path: args.path,
        commit_sha: snapshot.commit,
        blob_sha: file.sha,
        language,
        text,
      });
    },
  );

  const { references: _internalRefs, ...publicCached } = cached;
  const maxSymbols = args.max_symbols;
  const symbolsTruncated = maxSymbols !== undefined && publicCached.symbols.length > maxSymbols;
  const symbols = symbolsTruncated ? publicCached.symbols.slice(0, maxSymbols) : publicCached.symbols;
  const compactImports = args.compact_imports === true && args.include_imports !== false;

  const outline: FileOutline = {
    ...publicCached,
    // Cache entries are keyed by immutable Blob SHA only: identical content at a
    // different path, or in a different commit, must still report this request.
    path: args.path,
    blob_sha: file.sha,
    commit_sha: snapshot.commit,
    symbols,
    imports: args.include_imports === false || compactImports ? [] : publicCached.imports,
    ...(compactImports ? { imports_compact: [...new Set(publicCached.imports.map((imp) => imp.source))] } : {}),
    exports: args.include_exports === false ? [] : publicCached.exports,
    diagnostics: args.include_diagnostics === false ? [] : publicCached.diagnostics,
    truncated: publicCached.truncated || symbolsTruncated,
    ...(symbolsTruncated ? { symbols_truncated: true, total_symbols: publicCached.symbols.length } : {}),
  };
  return { ...outline, stats: await git.stats() };
}

export async function navigateSymbols(
  git: GitHub,
  args: {
    symbol: string;
    ref?: string;
    directory?: string;
    suffix?: string;
    max_files?: number;
    after_path?: string;
  },
) {
  const snapshot = await git.snapshot(args.ref);
  const dirEntry = args.directory ? await snapshot.entry(args.directory) : undefined;
  if (args.directory && (dirEntry?.type !== "tree" || !dirEntry.sha)) {
    throw new ToolError("directory_not_found", "The selected directory does not exist in this commit.");
  }
  const entries = await git.tree(dirEntry?.sha ?? snapshot.tree, true);
  const prefix = args.directory ? `${args.directory}/` : "";
  const maxFiles = Math.min(args.max_files ?? 20, V3_MAX_NAVIGATE_FILES);

  const candidates = entries
    .flatMap((entry) => {
      if (!entry.path || entry.type !== "blob" || !entry.sha || entry.size === undefined) return [];
      if (entry.mode !== "100644" && entry.mode !== "100755") return [];
      const fullPath = prefix + entry.path;
      const lang = detectLanguage(fullPath);
      if (!lang) return [];
      if (args.suffix && !fullPath.endsWith(args.suffix)) return [];
      if (args.after_path && fullPath <= args.after_path) return [];
      return [{ path: fullPath, sha: entry.sha, size: entry.size, language: lang }];
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const cache = await git.getCache();
  const repoKey = git.getRepoKey();
  const page: typeof candidates = [];
  const omitted: { path: string; reason: string; size?: number; status?: number }[] = [];
  let omittedTotal = 0;
  let inspectedFiles = 0;
  let parsedBytes = 0;
  let cachedFiles = 0;
  let cursor: string | null = null;
  let pageLimitedBy: "files" | "parse_bytes" | null = null;
  let index = 0;

  for (; index < candidates.length; index++) {
    if (page.length >= maxFiles) {
      pageLimitedBy = "files";
      break;
    }
    const candidate = candidates[index];
    if (candidate.size > V3_MAX_OUTLINE_BYTES) {
      inspectedFiles += 1;
      cursor = candidate.path;
      omittedTotal += 1;
      if (omitted.length < SEARCH_OMITTED_LIMIT) {
        omitted.push({ path: candidate.path, reason: "file_size", size: candidate.size });
      }
      continue;
    }
    // navigate still parses identifiers on each file, so cumulative parse budget applies;
    // allow a single large file alone when page is empty so cursor always advances.
    if (page.length > 0 && parsedBytes + candidate.size > V3_PAGE_PARSE_BYTES) {
      pageLimitedBy = "parse_bytes";
      break;
    }
    if (getCachedOutline(cache, repoKey, candidate.sha, candidate.language, "tree_sitter_wasm")) {
      cachedFiles += 1;
    }
    inspectedFiles += 1;
    cursor = candidate.path;
    parsedBytes += candidate.size;
    page.push(candidate);
  }

  const hasMore = index < candidates.length;
  const nextAfterPath = hasMore ? cursor : null;

  const texts = new Map<string, string>();
  const failures = new Map<string, { reason: string; status?: number }>();
  const unique = new Map<string, (typeof page)[number]>();
  for (const item of page) {
    if (!unique.has(item.sha)) unique.set(item.sha, item);
  }
  const small = [...unique.values()].filter((c) => c.size <= MAX_SEARCH_TEXT_BYTES);
  const large = [...unique.values()].filter((c) => c.size > MAX_SEARCH_TEXT_BYTES);

  const fetchRest = async (item: (typeof page)[number]) => {
    try {
      texts.set(item.sha, textOf(await git.blob(item.sha, item.size, V3_MAX_OUTLINE_BYTES)));
    } catch (error) {
      if (error instanceof ToolError && error.code === "not_text") {
        failures.set(item.sha, { reason: "not_text" });
      } else if (error instanceof ToolError && error.code === "request_limit") {
        failures.set(item.sha, { reason: "request_limit" });
      } else {
        failures.set(item.sha, {
          reason: "fetch_error",
          status: typeof error === "object" && error && "status" in error && typeof error.status === "number"
            ? error.status : undefined,
        });
      }
    }
  };

  if (small.length) {
    const batched = await git.blobTexts(snapshot.commit, small);
    const fallback: (typeof page)[number][] = [];
    for (const item of small) {
      const outcome = batched.get(item.sha);
      if (outcome?.ok) texts.set(item.sha, outcome.text);
      else if (outcome?.reason === "binary") failures.set(item.sha, { reason: "not_text" });
      else if (outcome?.reason === "integrity") failures.set(item.sha, { reason: "integrity" });
      else fallback.push(item);
    }
    const rest = pLimit(6);
    await Promise.all(fallback.map((item) => rest(() => fetchRest(item))));
  }
  if (large.length) {
    const rest = pLimit(4);
    await Promise.all(large.map((item) => rest(() => fetchRest(item))));
  }

  const definitions: (SymbolInfo & { path: string; blob_sha: string })[] = [];
  const imports: (ImportEdge & { path: string; blob_sha: string })[] = [];
  const candidateReferences: SymbolReferenceCandidate[] = [];
  const seenLanguages = new Set<SupportedLanguage>();
  let parsedFiles = 0;

  for (const item of page) {
    const text = texts.get(item.sha);
    if (text === undefined) {
      const failure = failures.get(item.sha) ?? { reason: "fetch_error" };
      omittedTotal += 1;
      if (omitted.length < SEARCH_OMITTED_LIMIT) {
        omitted.push({
          path: item.path,
          reason: failure.reason,
          ...(failure.status ? { status: failure.status } : {}),
        });
      }
      continue;
    }
    seenLanguages.add(item.language);
    let outline: FileOutline;
    try {
      outline = await loadCachedOutline(
        cache,
        repoKey,
        item.sha,
        item.language,
        "tree_sitter_wasm",
        () => extractFileOutline({
          path: item.path,
          commit_sha: snapshot.commit,
          blob_sha: item.sha,
          language: item.language,
          text,
        }),
      );
      parsedFiles += 1;
    } catch {
      omittedTotal += 1;
      if (omitted.length < SEARCH_OMITTED_LIMIT) {
        omitted.push({ path: item.path, reason: "parse_error" });
      }
      continue;
    }

    const defLines = new Set<number>();
    for (const sym of outline.symbols) {
      if (sym.name === args.symbol || sym.id === args.symbol) {
        definitions.push({ ...sym, path: item.path, blob_sha: item.sha });
        defLines.add(sym.name_range.start.line);
      }
    }
    for (const imp of outline.imports) {
      if (imp.names.includes(args.symbol) || imp.source.includes(args.symbol)) {
        imports.push({ ...imp, path: item.path, blob_sha: item.sha });
      }
    }

    const identifiers = await findIdentifierCandidates({
      language: item.language,
      text,
      symbol: args.symbol,
      limit: Math.max(0, 100 - candidateReferences.length),
    });
    for (const identifier of identifiers) {
      if (candidateReferences.length >= 100) break;
      if (defLines.has(identifier.line)) continue;
      candidateReferences.push({
        path: item.path,
        blob_sha: item.sha,
        symbol: args.symbol,
        line: identifier.line,
        column_utf16: identifier.column_utf16,
        column_utf8: identifier.column_utf8,
        byte_offset: identifier.byte_offset,
        context: identifier.context,
        enclosing_scope: enclosingScopeAtLine(outline.symbols, identifier.line),
        resolution: "heuristic_candidate_reference",
        call_site: identifier.call_site,
      });
    }
  }

  return {
    commit_sha: snapshot.commit,
    symbol: args.symbol,
    inspected_files: inspectedFiles,
    scanned_files: parsedFiles,
    parsed_files: parsedFiles,
    cached_files: cachedFiles,
    parsed_bytes: parsedBytes,
    omitted,
    omitted_total: omittedTotal,
    has_more: hasMore,
    next_after_path: nextAfterPath,
    page_limited_by: pageLimitedBy,
    resolution_taxonomy: {
      definitions: "syntax_definition",
      imports: "static_import",
      candidate_references: "heuristic_candidate_reference",
      semantic_indexer_verified: false,
    },
    definitions,
    imports,
    candidate_references: candidateReferences,
    dynamic_uncertainty: buildDynamicUncertainty(seenLanguages),
    stats: await git.stats(),
  };
}
