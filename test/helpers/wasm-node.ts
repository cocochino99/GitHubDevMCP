/**
 * Node-side harness that loads the exact same pinned .wasm artifacts the Worker
 * ships, through the exact same registry the Worker uses. Only the module
 * construction differs (synchronous WebAssembly.Module instead of wrangler's
 * CompiledWasm import), so unit tests exercise the real grammar and runtime.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GRAMMAR_ABI, GRAMMAR_VERSIONS } from "../../src/v3/queries";
import type { SupportedLanguage } from "../../src/v3/types";
import { registerCoreModule, registerLanguageModule } from "../../src/v3/wasm-loader";

const WASM_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "v3", "wasm");

const FILES: Record<SupportedLanguage, string> = {
  python: "tree-sitter-python.wasm",
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  jsx: "tree-sitter-javascript.wasm",
  rust: "tree-sitter-rust.wasm",
};

// @cloudflare/workers-types omits the Node dynamic-compile overload.
const compile = (bytes: Uint8Array): Promise<WebAssembly.Module> =>
  (WebAssembly as unknown as { compile(input: Uint8Array): Promise<WebAssembly.Module> }).compile(bytes);

let loaded = false;

export async function loadRealGrammars(): Promise<void> {
  if (loaded) return;
  registerCoreModule(await compile(readFileSync(join(WASM_DIR, "tree-sitter.wasm"))));
  for (const language of Object.keys(FILES) as SupportedLanguage[]) {
    registerLanguageModule(
      language,
      await compile(readFileSync(join(WASM_DIR, FILES[language]))),
      GRAMMAR_ABI[language],
      GRAMMAR_VERSIONS[language],
    );
  }
  loaded = true;
}
