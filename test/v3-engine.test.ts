import { beforeAll, describe, expect, it } from "vitest";
import {
  buildLineIndex,
  charIndexFromByteOffset,
  extractFileOutline,
  positionAt,
  positionFromCharOffset,
} from "../src/v3/parser";
import { detectLanguage, GRAMMAR_ABI, GRAMMAR_VERSIONS, QUERY_VERSION, STRUCTURE_QUERIES } from "../src/v3/queries";
import { personalizedPageRank } from "../src/v3/repomap";
import {
  engineCounters,
  engineCountersBalanced,
  isWasmLanguageReady,
  parseWithTree,
  treeSitterStatus,
} from "../src/v3/wasm-loader";
import { scanTextMulti } from "../src/v2/files";
import { loadRealGrammars } from "./helpers/wasm-node";

const commit = "a".repeat(40);

async function outlineOf(path: string, language: Parameters<typeof extractFileOutline>[0]["language"], text: string) {
  return extractFileOutline({ path, commit_sha: commit, blob_sha: "b".repeat(40), language, text });
}

describe("V3.0 engine on the real Tree-sitter WASM runtime", () => {
  beforeAll(async () => {
    await loadRealGrammars();
  });

  it("registers every supported grammar with its pinned ABI", () => {
    for (const language of ["python", "typescript", "tsx", "javascript", "jsx", "rust"] as const) {
      expect(isWasmLanguageReady(language)).toBe(true);
      expect(GRAMMAR_ABI[language]).toBeGreaterThanOrEqual(14);
    }
    const status = treeSitterStatus();
    expect(status.runtime).toBe("web-tree-sitter@0.27.2");
    expect(status.languages).toHaveLength(6);
    expect(detectLanguage("main.py")).toBe("python");
    expect(detectLanguage("web/App.tsx")).toBe("tsx");
    expect(detectLanguage("src/v3/parser.ts")).toBe("typescript");
    expect(detectLanguage("scripts/verify.mjs")).toBe("javascript");
    expect(detectLanguage("native/body3/src/runtime.rs")).toBe("rust");
    expect(detectLanguage("web/Widget.jsx")).toBe("jsx");
    expect(detectLanguage("README.md")).toBeNull();
    expect(QUERY_VERSION).toMatch(/^v3\.0\.1/);
    expect(STRUCTURE_QUERIES.python).toContain("class_definition");
  });

  it("extracts a real Python AST: decorated class, methods, nesting, imports, __all__", async () => {
    const py = [
      '"""Module docstring."""',
      "from core.brain import BrainEngine, trim as tr",
      "import asyncio, os",
      "",
      "MAX_RETRIES = 3",
      "_private = 1",
      "",
      "__all__ = [\"MAX_RETRIES\", \"MikuAgent\"]",
      "",
      "@dataclass",
      "class MikuAgent(BrainEngine):",
      "    \"\"\"Agent.\"\"\"",
      "",
      "    async def think(self, prompt: str) -> str:",
      "        def inner(x):",
      "            return x",
      "        return inner(prompt)",
      "",
      "async def helper(x, y):",
      "    return x + y",
      "",
      "def broken(:",
      "    pass",
    ].join("\n");
    const outline = await outlineOf("agent/miku.py", "python", py);

    expect(outline.engine.backend).toBe("tree_sitter_wasm");
    expect(outline.engine.support_level).toBe("full_ast_wasm");
    expect(outline.engine.grammar_version).toBe("tree-sitter-python@0.25.0");

    const ids = outline.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);
    expect(ids).toContain("class:MikuAgent");
    expect(ids).toContain("method:MikuAgent.think");
    expect(ids).toContain("function:MikuAgent.think.inner");
    expect(ids).toContain("function:helper");
    expect(ids).toContain("constant:MAX_RETRIES");

    const klass = outline.symbols.find((symbol) => symbol.id === "MikuAgent")!;
    // A decorated definition range starts at the decorator, not at `class`.
    expect(klass.enclosing_range.start.line).toBe(10);
    expect(klass.name_range.start.line).toBe(11);
    expect(klass.signature).toContain("class MikuAgent(BrainEngine)");

    const think = outline.symbols.find((symbol) => symbol.id === "MikuAgent.think")!;
    expect(think.enclosing_scope).toBe("MikuAgent");
    expect(think.nesting_depth).toBe(1);
    expect(think.parameters).toEqual(["self", "prompt: str"]);

    expect(outline.imports.map((edge) => edge.source)).toEqual(["core.brain", "asyncio", "os"]);
    expect(outline.imports[0].names).toEqual(["BrainEngine", "trim"]);
    expect(outline.exports.map((entry) => entry.name).sort()).toEqual(["MAX_RETRIES", "MikuAgent"]);
    // __all__ restricts the public surface: helper is intentionally not exported.
    expect(outline.symbols.find((symbol) => symbol.id === "helper")!.exported).toBe(false);
    expect(outline.symbols.find((symbol) => symbol.id === "MAX_RETRIES")!.exported).toBe(true);
    expect(outline.symbols.find((symbol) => symbol.id === "MikuAgent")!.exported).toBe(true);
    expect(outline.diagnostics.length).toBeGreaterThan(0);
    expect(outline.diagnostics[0].severity).toBe("error");
  });

  it("extracts a real TypeScript AST: interface, type alias, enum, class members, arrow functions", async () => {
    const ts = [
      'import { GitHub, type Repo } from "./github";',
      'import Def from "x";',
      "export interface RepoConfig { owner: string }",
      "export type Id = string;",
      "export enum Mode { Fast }",
      "export class Engine implements RepoConfig {",
      "  owner = 'x';",
      "  constructor(private token: string) {}",
      "  async run<U>(id: U): Promise<void> { return; }",
      "  get size(): number { return 1; }",
      "}",
      "export const createEngine = async (cfg: RepoConfig): Promise<Engine> => new Engine('t');",
    ].join("\n");
    const outline = await outlineOf("src/engine.ts", "typescript", ts);
    const ids = outline.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);

    expect(ids).toContain("interface:RepoConfig");
    expect(ids).toContain("type_alias:Id");
    expect(ids).toContain("enum:Mode");
    expect(ids).toContain("class:Engine");
    expect(ids).toContain("method:Engine.run");
    expect(ids).toContain("method:Engine.size");
    expect(ids).toContain("function:createEngine");

    const run = outline.symbols.find((symbol) => symbol.id === "Engine.run")!;
    expect(run.nesting_depth).toBe(1);
    expect(run.enclosing_scope).toBe("Engine");
    expect(run.exported).toBe(false);
    expect(outline.symbols.find((symbol) => symbol.id === "Engine")!.exported).toBe(true);
    expect(outline.imports[0].source).toBe("./github");
    expect(outline.imports[0].names).toContain("GitHub");
    expect(outline.imports[0].names).toContain("Repo");
    expect(outline.imports[1].is_default).toBe(true);
    expect(outline.exports.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["RepoConfig", "Id", "Mode", "Engine", "createEngine"]),
    );
    expect(outline.diagnostics).toHaveLength(0);
  });

  it("parses real TSX and JSX components including arrow components and JSX bodies", async () => {
    const tsx = [
      'import React from "react";',
      "export function App({ a }: { a: string }) {",
      "  const [s] = React.useState(0);",
      "  return <div className=\"x\">{a}<Child /></div>;",
      "}",
      "export const Btn = (p: { on: () => void }) => <button onClick={p.on} />;",
    ].join("\n");
    const tsxOutline = await outlineOf("web/App.tsx", "tsx", tsx);
    expect(tsxOutline.engine.language).toBe("tsx");
    expect(tsxOutline.symbols.map((symbol) => symbol.id)).toEqual(
      expect.arrayContaining(["App", "Btn"]),
    );
    expect(tsxOutline.diagnostics).toHaveLength(0);

    const jsx = [
      'import React from "react";',
      "export default function Widget() {",
      "  return <span>hi</span>;",
      "}",
      "export class Panel { render() { return <div />; } }",
    ].join("\n");
    const jsxOutline = await outlineOf("web/Widget.jsx", "jsx", jsx);
    const jsxIds = jsxOutline.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);
    expect(jsxIds).toContain("function:Widget");
    expect(jsxIds).toContain("class:Panel");
    expect(jsxIds).toContain("method:Panel.render");
    expect(jsxOutline.diagnostics).toHaveLength(0);
  });

  it("extracts a real Rust AST: struct, enum, trait, impl target, methods, const, use", async () => {
    const rs = [
      "use std::collections::{HashMap, HashSet};",
      "pub use crate::error::Error;",
      "pub struct ActorState { pub active: bool }",
      "pub enum Mode { Fast }",
      "pub trait Tick { fn tick(&self); }",
      "impl Tick for ActorState { fn tick(&self) {} }",
      "impl ActorState {",
      "    pub fn advance(&mut self, dt: f32) -> bool {",
      "        self.active = dt > 0.0;",
      "        self.active",
      "    }",
      "}",
      "pub const LIMIT: i32 = 3;",
      "pub type Alias = i32;",
      "fn free_fn() {}",
    ].join("\n");
    const outline = await outlineOf("native/body3/src/actor.rs", "rust", rs);
    const ids = outline.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);

    expect(ids).toContain("struct:ActorState");
    expect(ids).toContain("enum:Mode");
    expect(ids).toContain("trait:Tick");
    expect(ids).toContain("impl:impl:Tick for ActorState");
    expect(ids).toContain("impl:impl:ActorState");
    expect(ids).toContain("method:ActorState::advance");
    expect(ids).toContain("constant:LIMIT");
    expect(ids).toContain("type_alias:Alias");

    const advance = outline.symbols.find((symbol) => symbol.id === "ActorState::advance")!;
    expect(advance.enclosing_scope).toBe("ActorState");
    expect(advance.exported).toBe(true);
    expect(advance.parameters).toEqual(["&mut self", "dt: f32"]);
    expect(outline.imports.map((edge) => edge.source)).toContain("std::collections::{HashMap,HashSet}");
    expect(outline.exports.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["ActorState", "Mode", "Tick", "advance", "LIMIT", "Alias", "Error"]),
    );
    expect(outline.diagnostics).toHaveLength(0);
  });

  it("maps CJK, 4-byte emoji, CRLF, and multi-byte identifiers to exact UTF-16 and UTF-8 offsets", async () => {
    const source = 'const 标题 = "依存🔧";\r\nfunction 加速(参数) { return 参数; }\r\n';
    const outline = await outlineOf("src/unicode.ts", "typescript", source);
    const fn = outline.symbols.find((symbol) => symbol.id === "加速")!;
    expect(fn).toBeDefined();

    const starts = source.split(/(?<=\n)/u);
    const line2Prefix = starts[0] + starts[1].slice(0, starts[1].indexOf("function"));
    const expectedLine = 2;
    const expectedUtf8 = Buffer.byteLength(line2Prefix, "utf8");
    expect(fn.enclosing_range.start.line).toBe(expectedLine);
    expect(fn.enclosing_range.start.byte_offset).toBe(expectedUtf8);
    expect(fn.enclosing_range.start.column_utf16).toBe(0);

    const nameLine = starts[1];
    const nameIndex16 = nameLine.indexOf("加速");
    const expectedNameUtf8 = expectedUtf8 + Buffer.byteLength(nameLine.slice(0, nameIndex16), "utf8");
    expect(fn.name_range.start.byte_offset).toBe(expectedNameUtf8);
    expect(fn.name_range.start.column_utf16).toBe(nameIndex16);

    const index = buildLineIndex(source);
    const charIndex = charIndexFromByteOffset(index, fn.name_range.start.byte_offset);
    expect(source.slice(charIndex, charIndex + 2)).toBe("加速");
    expect(positionFromCharOffset(index, charIndex)).toEqual(fn.name_range.start);

    // Legacy UTF-16 helpers must agree with the AST-derived positions.
    expect(positionAt(index, 1, nameIndex16)).toEqual(fn.name_range.start);
  });

  it("disposes every Parser, Tree, and Query it creates", async () => {
    const before = { ...engineCounters };
    for (let round = 0; round < 20; round++) {
      await parseWithTree("python", "def f():\n    return 1\n", ({ root, query }) => {
        const q = query("(function_definition) @f");
        expect(q.captures(root).length).toBe(1);
        expect(root.type).toBe("module");
      });
    }
    expect(engineCounters.parsers_created - before.parsers_created).toBe(20);
    expect(engineCounters.trees_parsed - before.trees_parsed).toBe(20);
    expect(engineCounters.queries_created - before.queries_created).toBe(20);
    expect(engineCountersBalanced()).toBe(true);
  });

  it("releases resources even when a query is invalid", async () => {
    const before = { ...engineCounters };
    await expect(parseWithTree("rust", "fn f() {}", ({ root, query }) => {
      const bad = query("(this_node_type_does_not_exist) @x");
      return bad.captures(root);
    })).rejects.toThrow(/Bad node name/);
    expect(engineCounters.parsers_released - before.parsers_released).toBe(1);
    expect(engineCounters.trees_released - before.trees_released).toBe(1);
    expect(engineCountersBalanced()).toBe(true);
  });

  it("merges overlapping/contiguous context windows and separates gapped hunks", () => {
    const text = [
      "line 1 header",
      "line 2 alpha",
      "line 3 middle",
      "line 4 beta",
      "line 5 filler",
      "line 6 filler",
      "line 7 gap",
      "line 8 filler",
      "line 9 filler",
      "line 10 alpha beta",
    ].join("\r\n");
    const result = scanTextMulti(text, ["alpha", "beta", "alpha"], true, 2);
    expect(result.matched).toBe(3);
    expect(result.perNeedleCounts.alpha).toBe(2);
    expect(result.perNeedleCounts.beta).toBe(2);
    expect(result.contextHunks).toHaveLength(2);
    expect(result.contextHunks![0].start_line).toBe(1);
    expect(result.contextHunks![0].end_line).toBe(6);
    expect(result.contextHunks![0].match_lines).toEqual([2, 4]);
    expect(result.contextHunks![1].start_line).toBe(8);
    expect(result.contextHunks![1].end_line).toBe(10);
  });

  it("ranks hub and keyword-personalized files highest via personalizedPageRank", () => {
    const nodes = ["a.py", "hub.py", "leaf.py"];
    const edges = new Map([
      ["a.py", [{ dst: "hub.py", weight: 10 }]],
      ["leaf.py", [{ dst: "hub.py", weight: 10 }]],
      ["hub.py", [{ dst: "hub.py", weight: 0.1 }]],
    ]);
    const pers = new Map([["hub.py", 50]]);
    const ranks = personalizedPageRank(nodes, edges, pers);
    expect(ranks.get("hub.py") ?? 0).toBeGreaterThan(ranks.get("a.py") ?? 0);
    expect(ranks.get("hub.py") ?? 0).toBeGreaterThan(ranks.get("leaf.py") ?? 0);
  });
});
