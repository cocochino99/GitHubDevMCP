/**
 * Unified symbol, range, and code-intelligence schema for GitHubDevMCP V3.0.
 * Adapted from SCIP (scip-code/scip, Apache-2.0) position encoding, symbol roles,
 * and enclosing range semantics while strictly separating syntax-level facts
 * from heuristic references and semantic-indexer-verified references.
 */

export type SupportedLanguage = "python" | "typescript" | "tsx" | "javascript" | "jsx" | "rust";

export type LanguageSupportLevel = "full_ast_wasm" | "unsupported";

/** Matches SCIP PositionEncoding semantics explicitly. */
export type PositionEncoding = "utf16_code_units" | "utf8_bytes";

/** Bitset aligned with scip.proto SymbolRole. */
export const SymbolRole = {
  Unspecified: 0x0,
  Definition: 0x1,
  Import: 0x2,
  WriteAccess: 0x4,
  ReadAccess: 0x8,
  Export: 0x10,
} as const;

export type SymbolKind =
  | "module"
  | "class"
  | "struct"
  | "enum"
  | "trait"
  | "interface"
  | "type_alias"
  | "impl"
  | "function"
  | "method"
  | "constant"
  | "variable"
  | "import"
  | "export";

/**
 * Mandatory truthfulness taxonomy (Requirement VI):
 * - syntax_definition: Confirmed by syntax structure / AST definition node.
 * - static_import: Statically extractable import/use/export declaration.
 * - heuristic_candidate_reference: Name/scope/call-shape inferred candidate (NOT compiler-verified).
 * - semantic_verified: Reserved exclusively for language-specific semantic indexers (e.g., scip-python, rust-analyzer); NEVER emitted by syntax-only analysis.
 */
export type ResolutionTier =
  | "syntax_definition"
  | "static_import"
  | "heuristic_candidate_reference"
  | "semantic_verified";

export type SourcePosition = {
  /** 1-based line number. */
  line: number;
  /** 0-based UTF-16 code unit offset from line start (JS/TS/LSP standard). */
  column_utf16: number;
  /** 0-based UTF-8 byte offset from line start (Tree-sitter / Rust / SCIP UTF-8 standard). */
  column_utf8: number;
  /** 0-based UTF-8 byte offset from start of file (directly usable by v2_read_file). */
  byte_offset: number;
};

export type SourceRange = {
  start: SourcePosition;
  end: SourcePosition;
};

export type SymbolInfo = {
  id: string;
  name: string;
  kind: SymbolKind;
  role_mask: number;
  resolution: ResolutionTier;
  signature: string;
  parameters?: string[];
  enclosing_scope: string | null;
  nesting_depth: number;
  exported: boolean;
  /** Range of the symbol identifier itself. */
  name_range: SourceRange;
  /** Full enclosing declaration/body range for direct v2_read_file range reads. */
  enclosing_range: SourceRange;
};

export type ImportEdge = {
  source: string;
  names: string[];
  is_default?: boolean;
  is_namespace?: boolean;
  is_reexport?: boolean;
  resolution: "static_import";
  range: SourceRange;
};

export type ExportInfo = {
  name: string;
  kind: "named" | "default" | "reexport";
  source?: string;
  range: SourceRange;
};

export type SyntaxDiagnostic = {
  severity: "error" | "warning";
  code: string;
  message: string;
  range: SourceRange;
};

export type ParserEngineInfo = {
  backend: "tree_sitter_wasm";
  language: SupportedLanguage;
  support_level: LanguageSupportLevel;
  grammar_version: string;
  query_version: string;
  position_encodings: readonly ["utf16_code_units", "utf8_bytes"];
  note?: string;
};

export type FileOutline = {
  path: string;
  commit_sha: string;
  blob_sha: string;
  total_bytes: number;
  total_lines: number;
  line_ending: "lf" | "crlf" | "mixed" | "none";
  engine: ParserEngineInfo;
  symbols: SymbolInfo[];
  imports: ImportEdge[];
  imports_compact?: string[];
  exports: ExportInfo[];
  diagnostics: SyntaxDiagnostic[];
  /** Internal cached AST-captured callee/reference counts for RepoMap; stripped from public outline responses. */
  references?: Record<string, number>;
  truncated: boolean;
  symbols_truncated?: boolean;
  total_symbols?: number;
};

export type SymbolReferenceCandidate = {
  path: string;
  blob_sha: string;
  symbol: string;
  line: number;
  column_utf16: number;
  column_utf8: number;
  byte_offset: number;
  context: string;
  enclosing_scope: string | null;
  resolution: "heuristic_candidate_reference";
  call_site: boolean;
};

export type DynamicUncertaintyNotice = {
  language: SupportedLanguage;
  reason: string;
  affected_patterns: string[];
};

export type RepoMapFileEntry = {
  path: string;
  blob_sha: string;
  language: SupportedLanguage | "other";
  rank: number;
  matched_keywords: string[];
  imports: string[];
  symbols: {
    name: string;
    kind: SymbolKind;
    signature: string;
    enclosing_scope: string | null;
    start_line: number;
    end_line: number;
    start_byte: number;
    end_byte: number;
  }[];
};

export type StructuredMatch = {
  index: number;
  path: string;
  blob_sha: string;
  symbol_id: string;
  name: string;
  kind: SymbolKind;
  enclosing_scope: string | null;
  signature: string;
  enclosing_range: SourceRange;
  preview: string;
};
