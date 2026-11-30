/**
 * On-demand incremental structural index cache built on the existing
 * credential-isolated ObjectCache (lru-cache 11.5.4).
 *
 * Security & isolation guarantees (Requirement IX):
 * - Cache keys include token SHA-256 fingerprint (from ObjectCache), canonical
 *   repository name, immutable Blob SHA, language, grammar version, and query version.
 * - Stores ONLY lightweight JSON FileOutline summaries — never WASM Parser,
 *   Tree, or unbounded raw source text.
 * - Any file edit produces a new Blob SHA, automatically invalidating stale outlines.
 * - Branch HEAD is never cached; permission revocation expires within CACHE_TTL_MS.
 */
import type { ObjectCache } from "../v2/cache";
import { CACHE_TTL_MS } from "../v2/limits";
import { GRAMMAR_VERSIONS, QUERY_VERSION } from "./queries";
import type { FileOutline, SupportedLanguage } from "./types";

export function outlineCacheKey(
  cache: ObjectCache,
  repoKey: string,
  blobSha: string,
  language: SupportedLanguage,
  backend: "tree_sitter_wasm",
): string {
  const grammar = GRAMMAR_VERSIONS[language];
  return cache.key(
    repoKey,
    "v3_outline",
    `${blobSha}|${language}|${backend}|${grammar}|${QUERY_VERSION}`,
  );
}

export function getCachedOutline(
  cache: ObjectCache,
  repoKey: string,
  blobSha: string,
  language: SupportedLanguage,
  backend: "tree_sitter_wasm",
): FileOutline | undefined {
  return cache.get<FileOutline>(outlineCacheKey(cache, repoKey, blobSha, language, backend));
}

export async function loadCachedOutline(
  cache: ObjectCache,
  repoKey: string,
  blobSha: string,
  language: SupportedLanguage,
  backend: "tree_sitter_wasm",
  compute: () => Promise<FileOutline>,
): Promise<FileOutline> {
  const key = outlineCacheKey(cache, repoKey, blobSha, language, backend);
  return cache.load(
    key,
    compute,
    (outline) => {
      const refCount = outline.references ? Object.keys(outline.references).length : 0;
      const approxBytes = Math.min(
        256 * 1024,
        512 +
          outline.symbols.length * 220 +
          outline.imports.length * 120 +
          outline.diagnostics.length * 120 +
          refCount * 24,
      );
      return { kind: "json", value: outline, size: approxBytes };
    },
    CACHE_TTL_MS,
  );
}
