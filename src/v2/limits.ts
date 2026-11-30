export const VERSION = "3.1.0";

export const MAX_BLOB_BYTES = 4 * 1024 * 1024;
export const MAX_COMMIT_BYTES = 16 * 1024 * 1024;
export const MAX_PAGE_BYTES = 12 * 1024;
export const MAX_SEARCH_BYTES = 1024 * 1024;
export const MAX_SEARCH_TEXT_BYTES = 256 * 1024;
export const MAX_SEARCH_FILES = 30;
export const SEARCH_PAGE_BYTES = 2 * 1024 * 1024;
export const SEARCH_INSPECT_LIMIT = 2000;
export const SEARCH_OMITTED_LIMIT = 50;
export const GRAPHQL_BLOB_BATCH = 10;
export const CHUNK_BYTES = 96 * 1024;
export const MAX_OPERATIONS = 32;
export const INLINE_TREE_BYTES = 512 * 1024;

/** V2.2 bounded extensions integrated into V3.0. */
export const MAX_READ_RANGES = 16;
export const MAX_RANGE_TOTAL_BYTES = 32 * 1024;
export const MAX_SEARCH_NEEDLES = 16;
export const MAX_CONTEXT_LINES = 5;
export const MAX_LIST_ENTRIES = 200;
export const DRY_RUN_DIFF_MAX_BYTES = 32 * 1024;

/** V3.0/V3.0.1 structural analysis, symbol navigation, and RepoMap bounds. */
export const V3_MAX_OUTLINE_BYTES = 1024 * 1024;
export const V3_MAX_NAVIGATE_FILES = 30;
export const V3_MAX_REPOMAP_FILES = 30;
export const V3_REQUEST_BUDGET = 24;
/** Initial experimental cold-parse byte budget per page to protect Workers CPU. */
export const V3_PAGE_PARSE_BYTES = 384 * 1024;
/** Warm-cache byte budget per page when outlines are already cached. */
export const V3_PAGE_CACHED_BYTES = 2 * 1024 * 1024;
/** Cap on cached AST reference identifiers per file for RepoMap graph edges. */
export const V3_MAX_REF_IDENTS_PER_FILE = 200;

/** Workers Free allows 50 subrequests per invocation; every tool keeps headroom. */
export const READ_REQUEST_BUDGET = 12;
export const SEARCH_REQUEST_BUDGET = 24;
export const COMMIT_REQUEST_BUDGET = 48;
export const VERIFY_REQUEST_BUDGET = 48;

/** Immutable Git objects live at most five minutes so revoked repository
 * permissions take effect quickly. Mutable repository metadata is shorter. */
export const CACHE_TTL_MS = 5 * 60 * 1000;
export const CACHE_META_TTL_MS = 60 * 1000;
export const CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;

/** Recursive Trees are parsed only after this size guard to protect Worker CPU. */
export const MAX_TREE_BYTES = 4 * 1024 * 1024;
export const MAX_TREE_ENTRIES = 50_000;
