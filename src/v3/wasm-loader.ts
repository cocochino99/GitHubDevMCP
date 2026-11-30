/**
 * Real web-tree-sitter runtime for Cloudflare Workers.
 *
 * WebAssembly.Module values come from wrangler's CompiledWasm import rules
 * (`import grammar from "../wasm/tree-sitter-python.wasm"`), so the Worker never
 * fetches, base64-decodes, or dynamically compiles a grammar at request time.
 *
 * - Core runtime: web-tree-sitter 0.27.2 `Parser.init({ instantiateWasm })` with
 *   the pre-compiled core module, following the official emscripten hook.
 * - Grammars: `Language.loadSync(module)` from tree-sitter/tree-sitter
 *   lib/binding_web/src/language.ts (MIT).
 * - Resource hygiene: Parser, Tree, and every Query are disposed in `finally`.
 *   Language objects are immutable and cached per isolate (bounded by the six
 *   supported languages).
 */
import { Language, Parser, Query, type Node, type Tree } from "web-tree-sitter";
import type { SupportedLanguage } from "./types";

type LanguageRegistration = {
  module: WebAssembly.Module;
  abi: number;
  grammarVersion: string;
};

const registrations = new Map<SupportedLanguage, LanguageRegistration>();
const languages = new Map<SupportedLanguage, Language>();
let coreModule: WebAssembly.Module | null = null;
let initPromise: Promise<void> | null = null;
let initError: string | null = null;

/**
 * Registers the pre-compiled web-tree-sitter core module. Called once during
 * Worker bootstrap (or by the Node test harness with WebAssembly.compile).
 */
export function registerCoreModule(module: WebAssembly.Module): void {
  coreModule = module;
  initPromise = null;
  initError = null;
}

export function registerLanguageModule(
  language: SupportedLanguage,
  module: WebAssembly.Module,
  abi: number,
  grammarVersion: string,
): void {
  registrations.set(language, { module, abi, grammarVersion });
  languages.delete(language);
}

export function isWasmLanguageReady(language: SupportedLanguage): boolean {
  return coreModule !== null && registrations.has(language);
}

export function listWasmLanguages(): SupportedLanguage[] {
  return [...registrations.keys()];
}

export function treeSitterStatus(): {
  runtime: string;
  core_module: boolean;
  initialized: boolean;
  init_error: string | null;
  languages: { language: SupportedLanguage; grammar_version: string; abi: number; loaded: boolean }[];
} {
  return {
    runtime: "web-tree-sitter@0.27.2",
    core_module: coreModule !== null,
    initialized: initPromise !== null && initError === null,
    init_error: initError,
    languages: [...registrations.entries()].map(([language, entry]) => ({
      language,
      grammar_version: entry.grammarVersion,
      abi: entry.abi,
      loaded: languages.has(language),
    })),
  };
}

/** Clears every module and language handle. Test-only. */
export function resetWasmRegistry(): void {
  coreModule = null;
  initPromise = null;
  initError = null;
  registrations.clear();
  languages.clear();
}

async function ensureInitialized(): Promise<void> {
  if (!coreModule) throw new Error("web-tree-sitter core module is not registered");
  if (!initPromise) {
    const module = coreModule;
    initPromise = Parser.init({
      // Emscripten hook: instantiate the already-compiled core module instead of
      // fetching or compiling WebAssembly at runtime.
      instantiateWasm(
        imports: WebAssembly.Imports,
        receive: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void,
      ) {
        const instance = new WebAssembly.Instance(module, imports);
        receive(instance, module);
        return instance.exports as WebAssembly.Exports;
      },
    }).catch((error: unknown) => {
      initError = error instanceof Error ? error.message : String(error);
      initPromise = null;
      throw error;
    });
  }
  await initPromise;
}

function languageFor(language: SupportedLanguage): Language {
  const registered = registrations.get(language);
  if (!registered) throw new Error(`No Tree-sitter grammar registered for ${language}`);
  let loaded = languages.get(language);
  if (!loaded) {
    loaded = Language.loadSync(registered.module);
    if (loaded.abiVersion !== registered.abi) {
      throw new Error(
        `Grammar ABI mismatch for ${language}: manifest ${registered.abi}, module ${loaded.abiVersion}`,
      );
    }
    languages.set(language, loaded);
  }
  return loaded;
}

export type TreeContext = {
  root: Node;
  language: Language;
  /** Creates a Query that is disposed automatically when the callback returns. */
  query(source: string): Query;
};

/**
 * Live handle counters. Every created Parser/Tree/Query must be released before
 * the request settles; health checks and tests assert created == released.
 */
export const engineCounters = {
  parsers_created: 0,
  trees_parsed: 0,
  queries_created: 0,
  parsers_released: 0,
  trees_released: 0,
  queries_released: 0,
};

export function engineCountersBalanced(): boolean {
  return engineCounters.parsers_created === engineCounters.parsers_released &&
    engineCounters.trees_parsed === engineCounters.trees_released &&
    engineCounters.queries_created === engineCounters.queries_released;
}

/**
 * Parses `source` with the registered grammar and runs `fn` with the root node.
 * Parser, Tree, and all Queries created through the context are disposed before
 * this promise settles, on both the success and the error path.
 */
export async function parseWithTree<T>(
  language: SupportedLanguage,
  source: string,
  fn: (context: TreeContext) => T,
): Promise<T> {
  await ensureInitialized();
  const tsLanguage = languageFor(language);
  const parser = new Parser();
  engineCounters.parsers_created += 1;
  let tree: Tree | null = null;
  const queries: Query[] = [];
  try {
    parser.setLanguage(tsLanguage);
    tree = parser.parse(source);
    if (!tree) throw new Error(`Tree-sitter returned no tree for ${language}`);
    engineCounters.trees_parsed += 1;
    return fn({
      root: tree.rootNode,
      language: tsLanguage,
      query(querySource: string) {
        const query = new Query(tsLanguage, querySource);
        queries.push(query);
        engineCounters.queries_created += 1;
        return query;
      },
    });
  } finally {
    for (const query of queries) {
      try {
        query.delete();
        engineCounters.queries_released += 1;
      } catch { /* isolate teardown */ }
    }
    try {
      tree?.delete();
      if (tree) engineCounters.trees_released += 1;
    } catch { /* isolate teardown */ }
    try {
      parser.delete();
      engineCounters.parsers_released += 1;
    } catch { /* isolate teardown */ }
  }
}
