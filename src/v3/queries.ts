/**
 * Language detection, pinned grammar metadata, and the real Tree-sitter
 * S-expression queries used by the V3 structural engine.
 *
 * Query capture contract (per grammar, verified against the pinned .wasm ABI):
 *   @definition.<kind>  declaration node (class, struct, enum, trait, interface,
 *                       type_alias, impl, function, method, constant)
 *   @name               identifier/type_identifier node that names the declaration
 *   @import.node        import / use declaration
 *   @export.node        export declaration
 *   @ref.name           callee identifier inside a call expression
 *
 * The query text is generic Tree-sitter syntax (tree-sitter/tree-sitter,
 * MIT). Node names are taken from each grammar's node-types.json.
 */
import type { SupportedLanguage } from "./types";

export const QUERY_VERSION = "v3.0.1-tree-sitter-wasm-1";

/** Pinned grammar versions; mirrored in src/v3/wasm-manifest.json. */
export const GRAMMAR_VERSIONS: Record<SupportedLanguage, string> = {
  python: "tree-sitter-python@0.25.0",
  typescript: "tree-sitter-typescript@0.23.2",
  tsx: "tree-sitter-tsx@0.23.2",
  javascript: "tree-sitter-javascript@0.25.0",
  jsx: "tree-sitter-javascript@0.25.0",
  rust: "tree-sitter-rust@0.24.0",
};

/** Language ABI reported by the pinned .wasm module; verified at load time. */
export const GRAMMAR_ABI: Record<SupportedLanguage, number> = {
  python: 15,
  typescript: 14,
  tsx: 14,
  javascript: 15,
  jsx: 15,
  rust: 14,
};

const EXTENSION_MAP: Record<string, SupportedLanguage> = {
  ".py": "python",
  ".pyi": "python",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".rs": "rust",
};

export function detectLanguage(filePath: string): SupportedLanguage | null {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return null;
  return EXTENSION_MAP[lower.slice(dot)] ?? null;
}

const TYPESCRIPT_QUERY = `
(class_declaration name: (type_identifier) @name) @definition.class
(interface_declaration name: (type_identifier) @name) @definition.interface
(type_alias_declaration name: (type_identifier) @name) @definition.type_alias
(enum_declaration name: (identifier) @name) @definition.enum
(function_declaration name: (identifier) @name) @definition.function
(method_definition name: (property_identifier) @name) @definition.method
(lexical_declaration) @definition.lexical_decl
(import_statement) @import.node
(export_statement) @export.node
(call_expression function: (identifier) @ref.name) @ref.call
(call_expression function: (member_expression property: (property_identifier) @ref.name)) @ref.call
`;

const JAVASCRIPT_QUERY = `
(class_declaration name: (identifier) @name) @definition.class
(function_declaration name: (identifier) @name) @definition.function
(method_definition name: (property_identifier) @name) @definition.method
(lexical_declaration) @definition.lexical_decl
(import_statement) @import.node
(export_statement) @export.node
(call_expression function: (identifier) @ref.name) @ref.call
(call_expression function: (member_expression property: (property_identifier) @ref.name)) @ref.call
`;

export const STRUCTURE_QUERIES: Record<SupportedLanguage, string> = {
  python: `
(class_definition name: (identifier) @name) @definition.class
(function_definition name: (identifier) @name) @definition.function
(expression_statement (assignment left: (identifier) @name)) @definition.constant
(import_statement) @import.node
(import_from_statement) @import.node
(call function: (identifier) @ref.name) @ref.call
(call function: (attribute attribute: (identifier) @ref.name)) @ref.call
`,
  typescript: TYPESCRIPT_QUERY,
  tsx: TYPESCRIPT_QUERY,
  javascript: JAVASCRIPT_QUERY,
  jsx: JAVASCRIPT_QUERY,
  rust: `
(struct_item name: (type_identifier) @name) @definition.struct
(enum_item name: (type_identifier) @name) @definition.enum
(trait_item name: (type_identifier) @name) @definition.trait
(type_item name: (type_identifier) @name) @definition.type_alias
(impl_item) @definition.impl
(function_item name: (identifier) @name) @definition.function
(function_signature_item name: (identifier) @name) @definition.function
(const_item name: (identifier) @name) @definition.constant
(static_item name: (identifier) @name) @definition.constant
(use_declaration) @import.node
(call_expression function: (identifier) @ref.name) @ref.call
(call_expression function: (scoped_identifier name: (identifier) @ref.name)) @ref.call
(call_expression function: (field_expression field: (field_identifier) @ref.name)) @ref.call
`,
};

/**
 * Every identifier-ish node, used only to locate candidate references.
 * Results stay labelled `heuristic_candidate_reference`.
 */
export const IDENTIFIER_QUERIES: Record<SupportedLanguage, string> = {
  python: `(identifier) @identifier`,
  typescript: `(identifier) @identifier (property_identifier) @identifier (type_identifier) @identifier`,
  tsx: `(identifier) @identifier (property_identifier) @identifier (type_identifier) @identifier`,
  javascript: `(identifier) @identifier (property_identifier) @identifier`,
  jsx: `(identifier) @identifier (property_identifier) @identifier`,
  rust: `(identifier) @identifier (field_identifier) @identifier (type_identifier) @identifier`,
};
