import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

/**
 * Cloudflare imports `.wasm` as a pre-compiled WebAssembly.Module. Node cannot
 * import WebAssembly as an ES module, so tests compile the same artifact at
 * load time instead of replacing it with a mock.
 */
const compiledWasm = {
  name: "compiled-wasm",
  enforce: "pre" as const,
  load(id: string) {
    if (!id.endsWith(".wasm")) return null;
    return [
      'import { readFileSync } from "node:fs";',
      `export default new WebAssembly.Module(readFileSync(${JSON.stringify(id)}));`,
    ].join("\n");
  },
};

export default defineConfig({
  plugins: [compiledWasm],
  test: { include: ["test/worker.test.ts", "test/setup.test.mjs", "test/v3-engine.test.ts", "test/v301-regression.test.ts", "test/v31-import.test.ts"] },
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(new URL("./test/cloudflare-workers.mock.ts", import.meta.url)),
    },
  },
});
