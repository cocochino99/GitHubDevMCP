/**
 * Real workerd acceptance for the Tree-sitter WASM engine.
 *
 * `wrangler dev` builds test/wasm-probe/worker.ts with the same CompiledWasm
 * rules as the production Worker and serves it from a real workerd isolate.
 * Nothing here runs in Node/V8-only jest: the grammar modules are instantiated
 * by workerd itself.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";

const PORT = Number(process.env.WASM_PROBE_PORT ?? 8791);
const BASE = `http://127.0.0.1:${PORT}`;
const NL = String.fromCharCode(10);
const REPO = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

let server;

async function waitForHealth(timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return response.json();
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`workerd probe did not become ready: ${lastError?.message ?? "timeout"}`);
}

function startServer() {
  const child = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["wrangler", "dev", "-c", "test/wasm-probe/wrangler.jsonc", "--port", String(PORT), "--ip", "127.0.0.1"],
    // POSIX: own process group so the after hook can reap wrangler AND its workerd child.
    { cwd: REPO, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32",
      detached: process.platform !== "win32" },
  );
  const log = [];
  child.stdout.on("data", (chunk) => log.push(chunk.toString()));
  child.stderr.on("data", (chunk) => log.push(chunk.toString()));
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) console.error(log.join("").slice(-3000));
  });
  return child;
}

async function post(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.ok, true, JSON.stringify(json));
  return json;
}

const lines = (...values) => values.join(NL);

before(async () => {
  server = startServer();
  const health = await waitForHealth();
  assert.equal(health.status, "ok");
  assert.equal(health.parser.runtime, "web-tree-sitter@0.27.2");
  assert.equal(health.parser.core_module, true);
  assert.deepEqual(
    health.parser.languages.map((entry) => entry.language).sort(),
    ["javascript", "jsx", "python", "rust", "tsx", "typescript"],
  );
});

after(async () => {
  if (!server) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  // Kill the whole group: `npx wrangler dev` leaves workerd running if only the
  // wrapper gets SIGTERM, which otherwise keeps `node --test` alive forever.
  const exited = new Promise((resolve) => server.once("exit", resolve));
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {
    server.kill("SIGTERM");
  }
  const timer = setTimeout(() => {
    try { process.kill(-server.pid, "SIGKILL"); } catch { server.kill("SIGKILL"); }
  }, 5000);
  timer.unref();
  await exited;
});

test("workerd parses Python, JavaScript, TypeScript, TSX, and Rust with real grammars", async () => {
  const cases = [
    {
      language: "python",
      path: "agent/miku_agent.py",
      text: lines(
        "from core.brain import BrainEngine",
        "import asyncio",
        "",
        "__all__ = [\"MikuAgent\"]",
        "",
        "class MikuAgent(BrainEngine):",
        "    async def think(self, prompt: str) -> str:",
        "        return prompt",
        "",
        "def helper(x, y):",
        "    return x + y",
        "",
      ),
      expected: ["class:MikuAgent", "method:MikuAgent.think", "function:helper"],
    },
    {
      language: "javascript",
      path: "official_plugins/miku-bridge/index.js",
      text: lines(
        "import { EventEmitter } from 'node:events';",
        "export class Bridge extends EventEmitter {",
        "  send(payload) { return payload; }",
        "}",
        "export const makeBridge = (socket) => new Bridge(socket);",
        "",
      ),
      expected: ["class:Bridge", "method:Bridge.send", "function:makeBridge"],
    },
    {
      language: "typescript",
      path: "src/engine.ts",
      text: lines(
        "import { GitHub } from './github';",
        "export interface Config { owner: string }",
        "export class Engine {",
        "  async run<U>(id: U): Promise<void> { return; }",
        "}",
        "export const createEngine = (cfg: Config) => new Engine(cfg);",
        "",
      ),
      expected: ["interface:Config", "class:Engine", "method:Engine.run", "function:createEngine"],
    },
    {
      language: "tsx",
      path: "web/App.tsx",
      text: lines(
        "import React from 'react';",
        "export function App({ a }: { a: string }) {",
        "  return <div className=\"x\">{a}</div>;",
        "}",
        "export const Btn = (p: { on: () => void }) => <button onClick={p.on} />;",
        "",
      ),
      expected: ["function:App", "function:Btn"],
    },
    {
      language: "rust",
      path: "native/body3/src/actor.rs",
      text: lines(
        "use std::collections::HashMap;",
        "pub struct ActorState { pub active: bool }",
        "pub trait Tick { fn tick(&self); }",
        "impl Tick for ActorState { fn tick(&self) {} }",
        "impl ActorState {",
        "    pub fn advance(&mut self, dt: f32) -> bool { self.active = dt > 0.0; self.active }",
        "}",
        "",
      ),
      expected: ["struct:ActorState", "trait:Tick", "impl:impl:Tick for ActorState", "method:ActorState::advance"],
    },
  ];

  for (const item of cases) {
    const outline = await post("/parse", { language: item.language, path: item.path, text: item.text });
    assert.equal(outline.engine.backend, "tree_sitter_wasm");
    assert.equal(outline.engine.support_level, "full_ast_wasm");
    assert.equal(outline.diagnostics.length, 0, `${item.language}: ${JSON.stringify(outline.diagnostics)}`);
    const ids = outline.symbols.map((symbol) => `${symbol.kind}:${symbol.id}`);
    for (const expected of item.expected) {
      assert.ok(ids.includes(expected), `${item.language} missing ${expected}; got ${ids.join(", ")}`);
    }
    assert.ok(outline.elapsed_ms < 5000, `${item.language} parse took ${outline.elapsed_ms}ms`);
  }
});

test("workerd runs real Tree-sitter queries and reports captures", async () => {
  const source = lines("def alpha():", "    return beta(1)", "", "def gamma():", "    return alpha()", "");
  const result = await post("/query", {
    language: "python",
    text: source,
    query: "(function_definition name: (identifier) @name) @def",
  });
  const names = result.captures.filter((capture) => capture.name === "name").map((capture) => capture.text);
  assert.deepEqual(names, ["alpha", "gamma"]);
  const calls = await post("/query", {
    language: "python",
    text: source,
    query: "(call function: (identifier) @callee) @call",
  });
  assert.deepEqual(calls.captures.filter((capture) => capture.name === "callee").map((capture) => capture.text), [
    "beta",
    "alpha",
  ]);
});

test("workerd encodes CJK, emoji, and CRLF positions into UTF-16 and UTF-8 offsets", async () => {
  const crlf = String.fromCharCode(13, 10);
  const source = [
    "const 标题 = \"依存🔧\";",
    "function 加速(参数) { return 参数; }",
    "",
  ].join(crlf);
  const outline = await post("/parse", { language: "typescript", path: "src/unicode.ts", text: source });
  const fn = outline.symbols.find((symbol) => symbol.id === "加速");
  assert.ok(fn, JSON.stringify(outline.symbols.map((symbol) => symbol.id)));

  const firstLine = "const 标题 = \"依存🔧\";" + crlf;
  const prefix = firstLine;
  assert.equal(fn.enclosing_range.start.line, 2);
  assert.equal(fn.enclosing_range.start.byte_offset, Buffer.byteLength(prefix, "utf8"));
  assert.equal(outline.line_ending, "crlf");

  const nameIndex16 = "function ".length;
  assert.equal(fn.name_range.start.column_utf16, nameIndex16);
  assert.equal(
    fn.name_range.start.byte_offset,
    Buffer.byteLength(prefix, "utf8") + Buffer.byteLength("function ", "utf8"),
  );
  assert.equal(outline.diagnostics.length, 0);
});

test("workerd releases every Parser, Tree, and Query across repeated parses", async () => {
  const source = lines("class A:", "    def m(self):", "        return 1", "");
  for (let round = 0; round < 8; round++) {
    await post("/parse", { language: "python", path: "a.py", text: source });
  }
  const counters = await (await fetch(`${BASE}/counters`)).json();
  assert.equal(counters.parsers_created, counters.parsers_released);
  assert.equal(counters.trees_parsed, counters.trees_released);
  assert.equal(counters.queries_created, counters.queries_released);
  assert.ok(counters.parsers_created >= 8);
});

test("workerd parses a large TypeScript file within the CPU budget", async () => {
  const body = [];
  for (let index = 0; index < 1200; index++) {
    body.push(`export function handler${index}(input: string): string { return input + "${index}"; }`);
  }
  const text = body.join(NL) + NL;
  const outline = await post("/parse", { language: "typescript", path: "src/big.ts", text });
  assert.equal(outline.symbols.length, 400);
  assert.equal(outline.truncated, true);
  assert.equal(outline.diagnostics.length, 0);
  assert.ok(outline.elapsed_ms < 10_000, `large parse took ${outline.elapsed_ms}ms`);
  console.log(`large TypeScript ${text.length} bytes parsed in ${outline.elapsed_ms}ms with ${outline.symbols.length} symbols`);
});
