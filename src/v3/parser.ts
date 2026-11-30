/**
 * V3.0 Source Structure Extraction Engine — real Tree-sitter AST only.
 *
 * Every outline is produced by the pinned web-tree-sitter runtime and the
 * language grammar registered through wasm-loader.ts:
 *   parse -> Tree -> Query captures -> AST context (scope, signature, ranges).
 *
 * The previous self-contained lexical/block heuristics (regex declarations,
 * brace scanning, indent block detection, delimiter diagnostics) were removed
 * once the WASM engine was wired up: a syntax-only heuristic must never be
 * presented as, or allowed to drive, a structural AST result.
 */
import type { Node } from "web-tree-sitter";
import { utf8 } from "../v2/bytes";
import { ToolError } from "../v2/errors";
import { V3_MAX_REF_IDENTS_PER_FILE } from "../v2/limits";
import { GRAMMAR_VERSIONS, IDENTIFIER_QUERIES, QUERY_VERSION, STRUCTURE_QUERIES } from "./queries";
import { parseWithTree } from "./wasm-loader";
import {
  SymbolRole,
  type ExportInfo,
  type FileOutline,
  type ImportEdge,
  type ParserEngineInfo,
  type SourcePosition,
  type SourceRange,
  type SupportedLanguage,
  type SymbolInfo,
  type SymbolKind,
  type SyntaxDiagnostic,
} from "./types";

const MAX_SYMBOLS_PER_FILE = 400;
export const MAX_DIAGNOSTICS_PER_FILE = 40;
const MAX_SIGNATURE_CHARS = 180;

/**
 * Unified line-count rule shared across V2 readFile and V3 extractFileOutline:
 * empty file = 0 lines; trailing LF/CRLF terminates the last line without adding a phantom line.
 */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 && i + 1 < text.length) {
      lines += 1;
    }
  }
  return lines;
}

export type LineIndex = {
  /** Raw lines without trailing \r or \n. */
  lines: string[];
  /** UTF-16 start index in source string for each 0-based line. */
  lineCharStarts: number[];
  /** UTF-8 byte offset from start of file for each 0-based line. */
  lineByteStarts: number[];
  /** UTF-8 byte offset at end of each line (excluding \r\n / \n). */
  lineByteEnds: number[];
  /** UTF-8 byte offset after line terminator (or EOF). */
  lineByteNext: number[];
  totalBytes: number;
  lineEnding: "lf" | "crlf" | "mixed" | "none";
};

export function buildLineIndex(text: string): LineIndex {
  const lines: string[] = [];
  const lineCharStarts: number[] = [];
  const lineByteStarts: number[] = [];
  const lineByteEnds: number[] = [];
  const lineByteNext: number[] = [];
  let lfCount = 0;
  let crlfCount = 0;
  let charStart = 0;
  let byteOffset = 0;

  for (;;) {
    const nl = text.indexOf("\n", charStart);
    const hasNl = nl !== -1;
    const rawEnd = hasNl ? nl : text.length;
    const isCrLf = hasNl && rawEnd > charStart && text.charCodeAt(rawEnd - 1) === 13;
    const contentEnd = isCrLf ? rawEnd - 1 : rawEnd;
    if (hasNl) {
      if (isCrLf) crlfCount += 1;
      else lfCount += 1;
    }
    const lineText = text.slice(charStart, contentEnd);
    const contentBytes = utf8.encode(lineText).length;
    const endingBytes = hasNl ? (isCrLf ? 2 : 1) : 0;

    lines.push(lineText);
    lineCharStarts.push(charStart);
    lineByteStarts.push(byteOffset);
    lineByteEnds.push(byteOffset + contentBytes);
    lineByteNext.push(byteOffset + contentBytes + endingBytes);

    byteOffset += contentBytes + endingBytes;
    if (!hasNl) break;
    charStart = nl + 1;
  }

  const lineEnding: LineIndex["lineEnding"] =
    lfCount === 0 && crlfCount === 0 ? "none" :
    lfCount > 0 && crlfCount > 0 ? "mixed" :
    crlfCount > 0 ? "crlf" : "lf";

  return {
    lines,
    lineCharStarts,
    lineByteStarts,
    lineByteEnds,
    lineByteNext,
    totalBytes: byteOffset,
    lineEnding,
  };
}

export function positionAt(index: LineIndex, lineZeroBased: number, colUtf16: number): SourcePosition {
  const clampedLine = Math.max(0, Math.min(lineZeroBased, index.lines.length - 1));
  const lineText = index.lines[clampedLine] ?? "";
  const clampedCol = Math.max(0, Math.min(colUtf16, lineText.length));
  const colUtf8 = clampedCol === 0 ? 0 : utf8.encode(lineText.slice(0, clampedCol)).length;
  return {
    line: clampedLine + 1,
    column_utf16: clampedCol,
    column_utf8: colUtf8,
    byte_offset: (index.lineByteStarts[clampedLine] ?? 0) + colUtf8,
  };
}

export function rangeFromLines(
  index: LineIndex,
  startLineZero: number,
  startColUtf16: number,
  endLineZero: number,
  endColUtf16?: number,
): SourceRange {
  const safeEndLine = Math.max(startLineZero, Math.min(endLineZero, index.lines.length - 1));
  const resolvedEndCol = endColUtf16 ?? (index.lines[safeEndLine]?.length ?? 0);
  return {
    start: positionAt(index, startLineZero, startColUtf16),
    end: positionAt(index, safeEndLine, resolvedEndCol),
  };
}

function lineAtCharOffset(index: LineIndex, charOffset: number): number {
  let lo = 0;
  let hi = index.lineCharStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.lineCharStarts[mid] <= charOffset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Maps a UTF-16 index (web-tree-sitter's unit) to a full source position. */
export function positionFromCharOffset(index: LineIndex, charOffset: number): SourcePosition {
  const line = lineAtCharOffset(index, charOffset);
  const columnUtf16 = Math.max(0, charOffset - (index.lineCharStarts[line] ?? 0));
  return positionAt(index, line, columnUtf16);
}

/** Maps a UTF-8 byte offset back to a UTF-16 string index (for exact splicing). */
export function charIndexFromByteOffset(index: LineIndex, byteOffset: number): number {
  let lo = 0;
  let hi = index.lineByteStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.lineByteStarts[mid] <= byteOffset) lo = mid;
    else hi = mid - 1;
  }
  const lineText = index.lines[lo] ?? "";
  const targetBytes = Math.max(0, byteOffset - (index.lineByteStarts[lo] ?? 0));
  let bytes = 0;
  let colUtf16 = 0;
  while (colUtf16 < lineText.length && bytes < targetBytes) {
    const cp = lineText.codePointAt(colUtf16)!;
    const step16 = cp > 0xffff ? 2 : 1;
    const step8 = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + step8 > targetBytes) break;
    bytes += step8;
    colUtf16 += step16;
  }
  return (index.lineCharStarts[lo] ?? 0) + colUtf16;
}

export function rangeOfNode(index: LineIndex, node: Node): SourceRange {
  return {
    start: positionFromCharOffset(index, node.startIndex),
    end: positionFromCharOffset(index, node.endIndex),
  };
}

function cleanSignature(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_SIGNATURE_CHARS);
}

function signatureOfNode(node: Node, text: string): string {
  const body = node.childForFieldName("body");
  const limit = Math.min(node.endIndex, node.startIndex + 320);
  const end = body && body.startIndex > node.startIndex ? Math.min(body.startIndex, limit) : limit;
  const head = text.slice(node.startIndex, Math.max(node.startIndex, end));
  const firstLine = head.split("\n", 1)[0] ?? head;
  return cleanSignature(firstLine.replace(/[{(]\s*$/, "").trim());
}

function parametersOfNode(node: Node): string[] | undefined {
  const parameters = node.childForFieldName("parameters");
  if (!parameters) return undefined;
  const values: string[] = [];
  for (const child of parameters.namedChildren) {
    if (child.type === "comment") continue;
    const value = child.text.replace(/\s+/g, " ").trim();
    if (value) values.push(value.slice(0, 64));
    if (values.length >= 24) break;
  }
  return values;
}

function kindFromCapture(name: string): SymbolKind | null {
  const kind = name.slice("definition.".length);
  switch (kind) {
    case "class":
    case "struct":
    case "enum":
    case "trait":
    case "interface":
    case "type_alias":
    case "impl":
    case "function":
    case "method":
    case "constant":
      return kind;
    default:
      return null;
  }
}

function hasAncestor(node: Node, type: string): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (current.type === type) return true;
  }
  return false;
}

function unquote(value: string): string {
  return value.replace(/^["'`]|["'`]$/g, "");
}

type DefinitionNode = { node: Node; kind: SymbolKind; nameNode: Node | null; rangeOverride?: Node };

function collectPatternBindings(node: Node, out: Node[]): void {
  switch (node.type) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      out.push(node);
      return;
    case "pair_pattern": {
      const value = node.childForFieldName("value");
      if (value) collectPatternBindings(value, out);
      return;
    }
    case "assignment_pattern": {
      const left = node.childForFieldName("left");
      if (left) collectPatternBindings(left, out);
      return;
    }
    case "object_assignment_pattern": {
      const left = node.childForFieldName("left");
      if (left) collectPatternBindings(left, out);
      return;
    }
    case "rest_pattern":
    case "object_pattern":
    case "array_pattern":
      for (const child of node.namedChildren) collectPatternBindings(child, out);
      return;
    default:
      return;
  }
}

function isTopLevelJsLexical(node: Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === "program") return true;
  if (parent.type === "export_statement" && parent.parent?.type === "program") return true;
  return false;
}

export function collectDiagnostics(root: Node, index: LineIndex): SyntaxDiagnostic[] {
  const diagnostics: SyntaxDiagnostic[] = [];
  const walk = (node: Node): void => {
    if (diagnostics.length >= MAX_DIAGNOSTICS_PER_FILE) return;
    if (node.type === "ERROR" || node.isMissing) {
      diagnostics.push({
        severity: "error",
        code: node.isMissing ? "tree_sitter_missing_node" : "tree_sitter_syntax_error",
        message: node.isMissing
          ? `Missing expected syntax node (${node.type}).`
          : `Tree-sitter syntax error node: ${node.text.split("\n", 1)[0].slice(0, 120)}`,
        range: rangeOfNode(index, node),
      });
      return;
    }
    if (!node.hasError) return;
    // MISSING nodes are anonymous, so error traversal must include all children.
    for (const child of node.children) {
      walk(child);
      if (diagnostics.length >= MAX_DIAGNOSTICS_PER_FILE) return;
    }
  };
  walk(root);
  return diagnostics;
}

function pythonImports(node: Node, index: LineIndex): ImportEdge[] {
  const range = rangeOfNode(index, node);
  if (node.type === "import_statement") {
    const edges: ImportEdge[] = [];
    for (const child of node.namedChildren) {
      if (child.type === "dotted_name") {
        const source = child.text;
        edges.push({ source, names: [source.split(".").at(-1) ?? source], resolution: "static_import", range });
      } else if (child.type === "aliased_import") {
        const source = child.childForFieldName("name")?.text ?? child.text;
        edges.push({ source, names: [source.split(".").at(-1) ?? source], resolution: "static_import", range });
      }
    }
    return edges;
  }
  const moduleNode = node.childForFieldName("module_name");
  const source = moduleNode?.text ?? "";
  const names: string[] = [];
  for (const child of node.childrenForFieldName("name")) {
    const target = child.type === "aliased_import" ? child.childForFieldName("name") ?? child : child;
    names.push(target.text.split(".").at(-1) ?? target.text);
  }
  return [{ source, names, resolution: "static_import", range }];
}

function jsImports(node: Node, index: LineIndex): ImportEdge[] {
  const range = rangeOfNode(index, node);
  const sourceNode = node.childForFieldName("source");
  const source = sourceNode ? unquote(sourceNode.text) : "";
  const clause = node.namedChildren.find((child) => child.type === "import_clause");
  const names: string[] = [];
  let isDefault = false;
  let isNamespace = false;
  if (clause) {
    for (const child of clause.namedChildren) {
      if (child.type === "identifier") {
        names.push(child.text);
        isDefault = true;
      } else if (child.type === "namespace_import") {
        const identifier = child.namedChildren.find((item) => item.type === "identifier");
        if (identifier) names.push(identifier.text);
        isNamespace = true;
      } else if (child.type === "named_imports") {
        for (const specifier of child.namedChildren) {
          if (specifier.type !== "import_specifier") continue;
          const name = specifier.childForFieldName("name")?.text;
          if (name) names.push(name);
        }
      }
    }
  }
  return [{
    source,
    names,
    ...(isDefault ? { is_default: true } : {}),
    ...(isNamespace ? { is_namespace: true } : {}),
    resolution: "static_import",
    range,
  }];
}

function rustImports(node: Node, index: LineIndex): ImportEdge[] {
  const range = rangeOfNode(index, node);
  const argument = node.namedChildren.find((child) => child.type !== "visibility_modifier");
  const source = argument ? argument.text.replace(/\s+/g, "") : "";
  const leaf: string[] = [];
  const collect = (current: Node): void => {
    if (current.type === "identifier") {
      leaf.push(current.text);
      return;
    }
    for (const child of current.namedChildren) collect(child);
  };
  if (argument) collect(argument);
  const isReexport = node.namedChildren.some((child) => child.type === "visibility_modifier");
  return [{
    source,
    names: leaf.length ? leaf : [source.split("::").at(-1) ?? source],
    ...(isReexport ? { is_reexport: true } : {}),
    resolution: "static_import",
    range,
  }];
}

function jsExports(node: Node, index: LineIndex): ExportInfo[] {
  const range = rangeOfNode(index, node);
  const sourceNode = node.childForFieldName("source");
  const source = sourceNode ? unquote(sourceNode.text) : undefined;
  const isDefault = node.children.some((child) => child.type === "default");
  const declaration = node.childForFieldName("declaration");
  const exports: ExportInfo[] = [];
  if (declaration) {
    const nameNode = declaration.childForFieldName("name");
    if (nameNode) {
      exports.push({ name: nameNode.text, kind: isDefault ? "default" : "named", range });
    } else {
      const walkNames = (current: Node): void => {
        if (current.type === "variable_declarator") {
          const name = current.childForFieldName("name");
          if (name) exports.push({ name: name.text, kind: "named", range });
        }
        for (const child of current.namedChildren) walkNames(child);
      };
      walkNames(declaration);
    }
  }
  const clause = node.namedChildren.find((child) => child.type === "export_clause");
  if (clause) {
    for (const specifier of clause.namedChildren) {
      if (specifier.type !== "export_specifier") continue;
      const name = specifier.childForFieldName("name")?.text;
      if (name) exports.push({ name, kind: source ? "reexport" : "named", ...(source ? { source } : {}), range });
    }
  }
  if (!declaration && !clause && source) {
    exports.push({ name: "*", kind: "reexport", source, range });
  }
  return exports;
}

function pythonAllNames(root: Node): Map<string, Node> {
  const names = new Map<string, Node>();
  const walk = (node: Node): void => {
    if (node.type === "assignment") {
      const left = node.childForFieldName("left");
      const right = node.childForFieldName("right");
      if (left?.text === "__all__" && right) {
        const collect = (current: Node): void => {
          if (current.type === "string") {
            const value = unquote(current.text);
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) names.set(value, current);
          }
          for (const child of current.namedChildren) collect(child);
        };
        collect(right);
      }
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  return names;
}

type OutlineBody = {
  symbols: SymbolInfo[];
  imports: ImportEdge[];
  exports: ExportInfo[];
  diagnostics: SyntaxDiagnostic[];
  references: Record<string, number>;
  truncated: boolean;
};

export async function extractFileOutline(params: {
  path: string;
  commit_sha: string;
  blob_sha: string;
  language: SupportedLanguage;
  text: string;
}): Promise<FileOutline> {
  const index = buildLineIndex(params.text);
  const engine: ParserEngineInfo = {
    backend: "tree_sitter_wasm",
    language: params.language,
    support_level: "full_ast_wasm",
    grammar_version: GRAMMAR_VERSIONS[params.language],
    query_version: QUERY_VERSION,
    position_encodings: ["utf16_code_units", "utf8_bytes"],
    note: "Definitions, imports, exports and diagnostics come from the pinned Tree-sitter grammar; references remain syntax-level, never compiler-verified.",
  };

  let body: OutlineBody;
  try {
    body = await parseWithTree(params.language, params.text, ({ root, query }) => {
      const structures = query(STRUCTURE_QUERIES[params.language]);
      return outlineFromCaptures(params.language, root, params.text, index, structures.captures(root));
    });
  } catch (error) {
    throw new ToolError(
      "parser_unavailable",
      "The Tree-sitter WASM grammar for this language is not available in this deployment.",
      {
        path: params.path,
        language: params.language,
        grammar: GRAMMAR_VERSIONS[params.language],
        cause: error instanceof Error ? error.message : String(error),
      },
    );
  }

  return {
    path: params.path,
    commit_sha: params.commit_sha,
    blob_sha: params.blob_sha,
    total_bytes: index.totalBytes,
    total_lines: countLines(params.text),
    line_ending: index.lineEnding,
    engine,
    ...body,
  };
}

function outlineFromCaptures(
  language: SupportedLanguage,
  root: Node,
  text: string,
  index: LineIndex,
  captures: { name: string; node: Node }[],
): OutlineBody {
  const definitions = new Map<string, DefinitionNode>();
  const nameNodes: Node[] = [];
  const lexicalDecls = new Set<Node>();
  const refCounts = new Map<string, number>();

  for (const capture of captures) {
    if (capture.name === "definition.lexical_decl") {
      lexicalDecls.add(capture.node);
    } else if (capture.name.startsWith("definition.")) {
      const kind = kindFromCapture(capture.name);
      if (!kind) continue;
      const key = `${capture.node.startIndex}:${capture.node.endIndex}:${kind}`;
      if (!definitions.has(key)) {
        definitions.set(key, { node: capture.node, kind, nameNode: null });
      }
    } else if (capture.name === "name") {
      nameNodes.push(capture.node);
    } else if (capture.name === "ref.name") {
      const ident = capture.node.text;
      if (ident.length >= 2) {
        refCounts.set(ident, (refCounts.get(ident) ?? 0) + 1);
      }
    }
  }
  // Pair each @name with the closest enclosing definition capture.
  const defByStart = new Map<number, DefinitionNode>();
  for (const def of definitions.values()) {
    if (!defByStart.has(def.node.startIndex)) defByStart.set(def.node.startIndex, def);
  }
  for (const nameNode of nameNodes) {
    for (let current: Node | null = nameNode; current; current = current.parent) {
      const entry = defByStart.get(current.startIndex);
      if (entry && entry.node.endIndex === current.endIndex) {
        if (!entry.nameNode) entry.nameNode = nameNode;
        break;
      }
    }
  }

  // Expand TS/JS lexical declarations (`const` constants + arrow/function expressions) safely.
  for (const decl of lexicalDecls) {
    const isConst = decl.firstChild?.text === "const";
    const topLevel = isTopLevelJsLexical(decl);
    const declarators = decl.namedChildren.filter((child) => child.type === "variable_declarator");
    const singleDeclarator = declarators.length === 1;
    const exportOuter = decl.parent?.type === "export_statement" ? decl.parent : null;

    for (const declarator of declarators) {
      const nameField = declarator.childForFieldName("name");
      const valueField = declarator.childForFieldName("value");
      if (!nameField) continue;
      const isFunctionValue =
        valueField?.type === "arrow_function" || valueField?.type === "function_expression";

      if (nameField.type === "identifier") {
        if (isFunctionValue) {
          const rangeOverride = singleDeclarator ? (exportOuter ?? decl) : declarator;
          const key = `${declarator.startIndex}:${declarator.endIndex}:function:${nameField.text}`;
          if (!definitions.has(key)) {
            definitions.set(key, { node: declarator, kind: "function", nameNode: nameField, rangeOverride });
          }
        } else if (isConst && topLevel) {
          const rangeOverride = singleDeclarator ? (exportOuter ?? decl) : declarator;
          const key = `${declarator.startIndex}:${declarator.endIndex}:constant:${nameField.text}`;
          if (!definitions.has(key)) {
            definitions.set(key, { node: declarator, kind: "constant", nameNode: nameField, rangeOverride });
          }
        }
      } else if (isConst && topLevel && (nameField.type === "object_pattern" || nameField.type === "array_pattern")) {
        const bindings: Node[] = [];
        collectPatternBindings(nameField, bindings);
        for (const binding of bindings) {
          const key = `${binding.startIndex}:${binding.endIndex}:constant:${binding.text}`;
          if (!definitions.has(key)) {
            definitions.set(key, { node: binding, kind: "constant", nameNode: binding, rangeOverride: binding });
          }
        }
      }
    }
  }

  const ordered = [...definitions.values()].sort((left, right) => left.node.startIndex - right.node.startIndex);
  const symbols: SymbolInfo[] = [];
  const exports: ExportInfo[] = [];
  const imports: ImportEdge[] = [];
  const allNames = language === "python" ? pythonAllNames(root) : new Map<string, Node>();
  let truncated = false;

  type Scope = { endIndex: number; scopeName: string; kind: SymbolKind };
  const stack: Scope[] = [];

  const importNodes = new Set<Node>();
  const exportNodes = new Set<Node>();
  for (const capture of captures) {
    if (capture.name === "import.node") importNodes.add(capture.node);
    else if (capture.name === "export.node") exportNodes.add(capture.node);
  }
  for (const node of importNodes) {
    if (language === "python") imports.push(...pythonImports(node, index));
    else if (language === "rust") imports.push(...rustImports(node, index));
    else imports.push(...jsImports(node, index));
  }
  if (language === "python") {
    for (const [name, node] of allNames) {
      exports.push({ name, kind: "named", range: rangeOfNode(index, node) });
    }
  } else if (language !== "rust") {
    for (const node of exportNodes) exports.push(...jsExports(node, index));
  }

  for (const entry of ordered) {
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) {
      truncated = true;
      break;
    }
    const { node, kind: capturedKind } = entry;
    while (stack.length > 0 && stack.at(-1)!.endIndex <= node.startIndex) stack.pop();

    let kind = capturedKind;
    let name = entry.nameNode?.text ?? "";
    let nameNode = entry.nameNode;
    let exported = false;
    const scope = stack.length ? stack.at(-1)! : null;

    if (language === "python") {
      if (kind === "function" && scope?.kind === "class") kind = "method";
      if (kind === "constant") {
        if (!/^[A-Z][A-Z0-9_]{2,}$/.test(name) || stack.length > 0) continue;
      }
      const topLevel = stack.length === 0;
      exported = topLevel && !name.startsWith("_") && (allNames.size === 0 || allNames.has(name));
    } else if (language === "rust") {
      if (node.type === "impl_item") {
        const trait = node.childForFieldName("trait")?.text;
        const target = node.childForFieldName("type")?.text ?? "";
        name = trait ? `${trait} for ${target}` : target;
        nameNode = node.childForFieldName("type") ?? null;
        kind = "impl";
      } else {
        if (node.type === "function_item" || node.type === "function_signature_item") {
          if (scope?.kind === "impl" || scope?.kind === "trait") kind = "method";
        }
        exported = node.namedChildren.some((child) => child.type === "visibility_modifier");
      }
    } else {
      // An `export` keyword exports the declaration, never its nested members.
      exported = scope === null && hasAncestor(node, "export_statement");
    }

    if (!name) continue;

    const enclosingNode = pythonDecoratedOuter(node) ?? node;
    // `export` belongs to the declaration itself, never to its nested members.
    const exportOuter = node.parent?.type === "export_statement" ? node.parent : null;
    const rangeNode = entry.rangeOverride ?? exportOuter ?? enclosingNode;

    const id = kind === "impl"
      ? `impl:${name}`
      : scope ? `${scope.scopeName}${language === "rust" ? "::" : "."}${name}` : name;
    const parameters = parametersOfNode(node);

    const symbol: SymbolInfo = {
      id,
      name,
      kind,
      role_mask: SymbolRole.Definition | (exported ? SymbolRole.Export : 0),
      resolution: "syntax_definition",
      signature: signatureOfNode(node, text),
      ...(parameters ? { parameters } : {}),
      enclosing_scope: scope ? scope.scopeName : null,
      nesting_depth: stack.length,
      exported,
      name_range: nameNode ? rangeOfNode(index, nameNode) : rangeOfNode(index, node),
      enclosing_range: rangeOfNode(index, rangeNode),
    };
    symbols.push(symbol);

    if (language === "rust" && exported) {
      exports.push({ name, kind: "named", range: symbol.name_range });
    }

    stack.push({
      endIndex: rangeNode.endIndex,
      // Rust methods are scoped by their impl target type, not by the impl id.
      scopeName: kind === "impl" ? name.replace(/^.* for /, "") : id,
      kind,
    });
  }

  if (language === "python" && allNames.size === 0) {
    // Without __all__, Python's public surface is its module-level names.
    for (const symbol of symbols) {
      if (!symbol.exported || symbol.nesting_depth > 0) continue;
      if (symbol.kind !== "class" && symbol.kind !== "function" && symbol.kind !== "constant") continue;
      exports.push({ name: symbol.name, kind: "named", range: symbol.name_range });
    }
  }

  if (language === "rust") {
    for (const node of importNodes) {
      const edge = rustImports(node, index)[0];
      if (!edge?.is_reexport) continue;
      for (const name of edge.names) {
        exports.push({ name, kind: "reexport", source: edge.source, range: edge.range });
      }
    }
  }

  const references: Record<string, number> = {};
  const topRefs = [...refCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, V3_MAX_REF_IDENTS_PER_FILE);
  for (const [ident, count] of topRefs) {
    references[ident] = count;
  }

  return {
    symbols,
    imports,
    exports,
    diagnostics: collectDiagnostics(root, index),
    references,
    truncated,
  };
}

function pythonDecoratedOuter(node: Node): Node | null {
  return node.parent?.type === "decorated_definition" ? node.parent : null;
}

export type IdentifierCandidate = {
  line: number;
  column_utf16: number;
  column_utf8: number;
  byte_offset: number;
  context: string;
  call_site: boolean;
};

/**
 * Locates identifier occurrences of `symbol` through the AST, so text inside
 * strings, comments, and unrelated declarations never becomes a "reference".
 * These stay syntax-level candidates: no scope resolution, no type checking.
 */
export async function findIdentifierCandidates(params: {
  language: SupportedLanguage;
  text: string;
  symbol: string;
  limit?: number;
}): Promise<IdentifierCandidate[]> {
  const limit = params.limit ?? 100;
  const index = buildLineIndex(params.text);
  return parseWithTree(params.language, params.text, ({ root, query }) => {
    const identifiers = query(IDENTIFIER_QUERIES[params.language]);
    const found: IdentifierCandidate[] = [];
    for (const capture of identifiers.captures(root)) {
      if (found.length >= limit) break;
      if (capture.node.text !== params.symbol) continue;
      const position = positionFromCharOffset(index, capture.node.startIndex);
      const lineText = index.lines[position.line - 1] ?? "";
      const parentType = capture.node.parent?.type ?? "";
      found.push({
        line: position.line,
        column_utf16: position.column_utf16,
        column_utf8: position.column_utf8,
        byte_offset: position.byte_offset,
        context: lineText.trim().slice(0, 200),
        call_site: parentType === "call" || parentType === "call_expression" || parentType === "new_expression",
      });
    }
    return found;
  });
}
