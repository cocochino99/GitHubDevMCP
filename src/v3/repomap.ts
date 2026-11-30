/**
 * Compact Repository Map (RepoMap) Engine — V3.0.1.
 *
 * Ported from Aider's RepoMap ranking algorithm (Aider-AI/aider, commit 5dc9490,
 * aider/repomap.py, Apache-2.0) into zero-dependency TypeScript for Cloudflare Workers:
 * - Deterministic lexicographic candidate pagination pinned to a single Commit SHA
 *   with cumulative cold/warm parse-byte budgets (never drops files silently).
 * - Builds a weighted directed reference graph from AST-captured callee identifiers
 *   and static imports (zero repeated full-text scanning), labeled as syntax-level.
 * - Applies Aider's identifier multipliers (mentioned keywords *10, snake/camel/kebab >=8 *10,
 *   _private *0.1, >5 definers *0.1, sqrt(num_refs)).
 * - Runs iterative personalized PageRank (damping = 0.85, 25 iterations) in pure TS.
 */
import pLimit from "p-limit";
import { textOf } from "../v2/bytes";
import { ToolError } from "../v2/errors";
import { GitHub } from "../v2/github";
import {
  MAX_SEARCH_TEXT_BYTES,
  SEARCH_OMITTED_LIMIT,
  V3_MAX_OUTLINE_BYTES,
  V3_MAX_REPOMAP_FILES,
  V3_PAGE_CACHED_BYTES,
  V3_PAGE_PARSE_BYTES,
} from "../v2/limits";
import { getCachedOutline, loadCachedOutline } from "./index-cache";
import { extractFileOutline } from "./parser";
import { detectLanguage } from "./queries";
import type { FileOutline, RepoMapFileEntry, SupportedLanguage } from "./types";

type GraphEdge = { dst: string; weight: number };
type RepoMapOmitted = { path: string; reason: string; size?: number; status?: number };

/**
 * Pure TypeScript personalized PageRank matching NetworkX's pagerank_alg.py semantics
 * used in Aider's repomap.py.
 */
export function personalizedPageRank(
  nodes: string[],
  outEdges: Map<string, GraphEdge[]>,
  personalization: Map<string, number>,
  damping = 0.85,
  iterations = 25,
): Map<string, number> {
  const n = nodes.length;
  const ranks = new Map<string, number>();
  if (n === 0) return ranks;

  const pers = new Map<string, number>();
  let persSum = 0;
  for (const node of nodes) {
    const val = personalization.get(node) ?? 0;
    persSum += val;
  }
  for (const node of nodes) {
    const p = persSum > 0 ? (personalization.get(node) ?? 0) / persSum : 1 / n;
    pers.set(node, p);
    ranks.set(node, 1 / n);
  }

  for (let iter = 0; iter < iterations; iter++) {
    const next = new Map<string, number>();
    for (const node of nodes) next.set(node, 0);

    let danglingSum = 0;
    for (const src of nodes) {
      const srcRank = ranks.get(src) ?? 0;
      const edges = outEdges.get(src);
      if (!edges || edges.length === 0) {
        danglingSum += srcRank;
        continue;
      }
      let totalWeight = 0;
      for (const edge of edges) totalWeight += edge.weight;
      if (totalWeight <= 0) {
        danglingSum += srcRank;
        continue;
      }
      for (const edge of edges) {
        next.set(edge.dst, (next.get(edge.dst) ?? 0) + damping * srcRank * (edge.weight / totalWeight));
      }
    }

    for (const node of nodes) {
      const p = pers.get(node) ?? 1 / n;
      next.set(node, (next.get(node) ?? 0) + damping * danglingSum * p + (1 - damping) * p);
    }

    for (const [node, value] of next) ranks.set(node, value);
  }
  return ranks;
}

function identifierWeight(ident: string, definerCount: number, keywords: Set<string>): number {
  let mul = 1.0;
  const lower = ident.toLowerCase();
  if (keywords.has(lower)) mul *= 10;
  const isSnake = ident.includes("_") && /[A-Za-z]/.test(ident);
  const isCamel = /[A-Z]/.test(ident) && /[a-z]/.test(ident);
  if ((isSnake || isCamel) && ident.length >= 8) mul *= 10;
  if (ident.startsWith("_")) mul *= 0.1;
  if (definerCount > 5) mul *= 0.1;
  return mul;
}

function moduleStem(filePath: string): string {
  const base = filePath.split("/").at(-1) ?? filePath;
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

export async function buildRepoMap(
  git: GitHub,
  args: {
    ref?: string;
    directory?: string;
    keywords?: string[];
    max_files?: number;
    max_symbols_per_file?: number;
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
  const maxFiles = Math.min(args.max_files ?? 20, V3_MAX_REPOMAP_FILES);
  const maxSymbolsPerFile = Math.min(args.max_symbols_per_file ?? 15, 40);
  const keywords = new Set((args.keywords ?? []).map((k) => k.trim().toLowerCase()).filter(Boolean));

  // Deterministic lexicographic candidate list pinned to snapshot.commit.
  // Oversized files stay in the stream so they are explicitly reported in `omitted`
  // rather than silently vanished.
  const candidates = entries
    .flatMap((entry) => {
      if (!entry.path || entry.type !== "blob" || !entry.sha || entry.size === undefined) return [];
      if (entry.mode !== "100644" && entry.mode !== "100755") return [];
      const fullPath = prefix + entry.path;
      const language = detectLanguage(fullPath);
      if (!language) return [];
      if (args.after_path && fullPath <= args.after_path) return [];
      return [{ path: fullPath, sha: entry.sha, size: entry.size, language }];
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const cache = await git.getCache();
  const repoKey = git.getRepoKey();

  const page: {
    path: string;
    sha: string;
    size: number;
    language: SupportedLanguage;
    cachedOutline?: FileOutline;
  }[] = [];
  const omitted: RepoMapOmitted[] = [];
  let omittedTotal = 0;
  let inspectedFiles = 0;
  let coldParsedBytes = 0;
  let cachedBytes = 0;
  let cachedFiles = 0;
  let cursor: string | null = null;
  let pageLimitedBy: "files" | "parse_bytes" | "cached_bytes" | null = null;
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

    const cachedOutline = getCachedOutline(cache, repoKey, candidate.sha, candidate.language, "tree_sitter_wasm");
    if (cachedOutline) {
      if (page.length > 0 && cachedBytes + candidate.size > V3_PAGE_CACHED_BYTES) {
        pageLimitedBy = "cached_bytes";
        break;
      }
      inspectedFiles += 1;
      cursor = candidate.path;
      cachedBytes += candidate.size;
      cachedFiles += 1;
      page.push({ ...candidate, cachedOutline });
    } else {
      // Allow a single large file (<= V3_MAX_OUTLINE_BYTES) when page is empty so the cursor always advances.
      if (page.length > 0 && coldParsedBytes + candidate.size > V3_PAGE_PARSE_BYTES) {
        pageLimitedBy = "parse_bytes";
        break;
      }
      inspectedFiles += 1;
      cursor = candidate.path;
      coldParsedBytes += candidate.size;
      page.push(candidate);
    }
  }

  const hasMore = index < candidates.length;
  const nextAfterPath = hasMore ? cursor : null;

  // Fetch blobs only for cold-cache files; record every failure explicitly in `omitted`.
  const coldItems = page.filter((item) => !item.cachedOutline);
  const texts = new Map<string, string>();
  const failures = new Map<string, { reason: string; status?: number }>();
  const uniqueCold = new Map<string, (typeof coldItems)[number]>();
  for (const item of coldItems) {
    if (!uniqueCold.has(item.sha)) uniqueCold.set(item.sha, item);
  }
  const small = [...uniqueCold.values()].filter((c) => c.size <= MAX_SEARCH_TEXT_BYTES);
  const large = [...uniqueCold.values()].filter((c) => c.size > MAX_SEARCH_TEXT_BYTES);

  const fetchRest = async (item: (typeof coldItems)[number]) => {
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
    const fallback: (typeof coldItems)[number][] = [];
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

  const outlines = new Map<string, { outline: FileOutline; language: SupportedLanguage; sha: string }>();
  const defines = new Map<string, Set<string>>();
  const stemToFiles = new Map<string, Set<string>>();
  let parsedFiles = 0;

  for (const item of page) {
    let outline = item.cachedOutline;
    if (!outline) {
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
    }

    outlines.set(item.path, { outline, language: item.language, sha: item.sha });
    const stem = moduleStem(item.path);
    if (stem.length >= 2) {
      if (!stemToFiles.has(stem)) stemToFiles.set(stem, new Set());
      stemToFiles.get(stem)!.add(item.path);
    }
    for (const sym of outline.symbols) {
      if (!defines.has(sym.name)) defines.set(sym.name, new Set());
      defines.get(sym.name)!.add(item.path);
    }
  }

  const nodes = [...outlines.keys()];
  const outEdges = new Map<string, GraphEdge[]>();
  const personalization = new Map<string, number>();
  const basePers = nodes.length > 0 ? 100 / nodes.length : 1;

  for (const [filePath, data] of outlines) {
    const lowerPath = filePath.toLowerCase();
    let pers = 0;
    for (const kw of keywords) {
      if (lowerPath.includes(kw)) pers += basePers;
      else if (data.outline.symbols.some((s) => s.name.toLowerCase().includes(kw))) {
        pers += basePers * 0.5;
      }
    }
    if (/(?:^|\/)(?:main|index|app|lib|runtime|server)\.[a-z]+$/i.test(filePath)) {
      pers += basePers * 0.5;
    }
    if (pers > 0) personalization.set(filePath, pers);

    const edges: GraphEdge[] = [];
    const targetWeights = new Map<string, number>();

    // Build Aider-style weighted edges from AST-captured callee identifiers (zero full-text rescanning).
    if (data.outline.references) {
      for (const [ident, rawCount] of Object.entries(data.outline.references)) {
        if (ident.length < 2) continue;
        const definers = defines.get(ident);
        if (!definers) continue;
        const weight = identifierWeight(ident, definers.size, keywords) * Math.sqrt(Math.min(rawCount, 25));
        for (const definer of definers) {
          if (definer === filePath) continue;
          targetWeights.set(definer, (targetWeights.get(definer) ?? 0) + weight);
        }
      }
    }

    // Add static import edges (imported symbol names and imported module stems).
    for (const imp of data.outline.imports) {
      for (const impName of imp.names) {
        const definers = defines.get(impName);
        if (!definers) continue;
        const weight = identifierWeight(impName, definers.size, keywords);
        for (const definer of definers) {
          if (definer === filePath) continue;
          targetWeights.set(definer, (targetWeights.get(definer) ?? 0) + weight);
        }
      }
      const sourceTail = imp.source
        .split(/[/.:]/)
        .filter(Boolean)
        .at(-1)
        ?.toLowerCase();
      if (sourceTail) {
        const stemTargets = stemToFiles.get(sourceTail);
        if (stemTargets) {
          for (const targetFile of stemTargets) {
            if (targetFile === filePath) continue;
            targetWeights.set(targetFile, (targetWeights.get(targetFile) ?? 0) + 2.0);
          }
        }
      }
    }

    // Add self-edge fallback so isolated entry modules retain positive PageRank mass.
    if (targetWeights.size === 0 && data.outline.symbols.length > 0) {
      targetWeights.set(filePath, 0.1);
    }
    for (const [dst, weight] of targetWeights) {
      edges.push({ dst, weight });
    }
    outEdges.set(filePath, edges);
  }

  const ranks = personalizedPageRank(nodes, outEdges, personalization);
  const files: RepoMapFileEntry[] = nodes
    .map((filePath) => {
      const data = outlines.get(filePath)!;
      const matchedKeywords: string[] = [];
      for (const kw of keywords) {
        if (filePath.toLowerCase().includes(kw) || data.outline.symbols.some((s) => s.name.toLowerCase().includes(kw))) {
          matchedKeywords.push(kw);
        }
      }
      const rankedSymbols = [...data.outline.symbols]
        .sort((a, b) => {
          const aKw = matchedKeywords.some((kw) => a.name.toLowerCase().includes(kw)) ? 1 : 0;
          const bKw = matchedKeywords.some((kw) => b.name.toLowerCase().includes(kw)) ? 1 : 0;
          if (aKw !== bKw) return bKw - aKw;
          if (a.exported !== b.exported) return a.exported ? -1 : 1;
          return a.nesting_depth - b.nesting_depth || a.enclosing_range.start.line - b.enclosing_range.start.line;
        })
        .slice(0, maxSymbolsPerFile)
        .map((s) => ({
          name: s.name,
          kind: s.kind,
          signature: s.signature,
          enclosing_scope: s.enclosing_scope,
          start_line: s.enclosing_range.start.line,
          end_line: s.enclosing_range.end.line,
          start_byte: s.enclosing_range.start.byte_offset,
          end_byte: s.enclosing_range.end.byte_offset,
        }));

      return {
        path: filePath,
        blob_sha: data.sha,
        language: data.language,
        rank: Number((ranks.get(filePath) ?? 0).toFixed(6)),
        matched_keywords: matchedKeywords,
        imports: data.outline.imports.slice(0, 15).map((imp) => imp.source),
        symbols: rankedSymbols,
      };
    })
    .sort((a, b) => b.rank - a.rank || (a.path < b.path ? -1 : 1));

  return {
    commit_sha: snapshot.commit,
    directory: args.directory ?? null,
    total_candidate_files: candidates.length,
    inspected_files: inspectedFiles,
    parsed_files: parsedFiles,
    cached_files: cachedFiles,
    cold_parsed_bytes: coldParsedBytes,
    mapped_files: files.length,
    omitted,
    omitted_total: omittedTotal,
    has_more: hasMore,
    next_after_path: nextAfterPath,
    page_limited_by: pageLimitedBy,
    pagination_order: "lexicographic_path",
    ranking_algorithm: "aider_personalized_pagerank_v1",
    reference_graph_tier: "syntax_calls_and_static_imports",
    files,
    stats: await git.stats(),
  };
}
