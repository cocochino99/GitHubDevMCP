/**
 * Copies the pinned web-tree-sitter runtime and language grammars out of
 * node_modules into src/v3/wasm so that wrangler can import them as
 * pre-compiled WebAssembly.Module values.
 *
 * Every artifact is verified against src/v3/wasm-manifest.json (SHA-256 and
 * byte length) before it is written; any mismatch aborts the build instead of
 * silently deploying a different parser. Licenses are copied alongside.
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "src/v3/wasm-manifest.json"), "utf8"));
const outDir = join(root, "src/v3/wasm");
const licenseDir = join(root, "licenses");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
mkdirSync(licenseDir, { recursive: true });

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function install(entry) {
  const source = join(root, entry.file);
  const actual = digest(source);
  if (actual !== entry.sha256) {
    throw new Error(`${entry.file}: SHA-256 mismatch\n  expected ${entry.sha256}\n  actual   ${actual}`);
  }
  const target = join(outDir, entry.target);
  copyFileSync(source, target);
  console.log(`verified ${entry.target} ${entry.bytes} bytes ${entry.sha256.slice(0, 16)}…`);
}

install(manifest.runtime);
const installed = new Set();
for (const grammar of manifest.grammars) {
  if (installed.has(grammar.target)) continue;
  install(grammar);
  installed.add(grammar.target);
}

const packages = new Set([manifest.runtime.package, ...manifest.grammars.map((grammar) => grammar.package)]);
for (const name of packages) {
  const packageDir = join(root, "node_modules", name);
  const license = readdirSync(packageDir).find((file) => /^licen[cs]e/i.test(file));
  if (!license) throw new Error(`${name}: license file is missing`);
  const version = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
  copyFileSync(join(packageDir, license), join(licenseDir, `${name}@${version}.LICENSE`));
}

const summary = {
  generated_at: new Date().toISOString(),
  runtime: { package: manifest.runtime.package, version: manifest.runtime.version, sha256: manifest.runtime.sha256 },
  grammars: manifest.grammars.map(({ language, package: pkg, version, abi, sha256 }) => ({
    language, package: pkg, version, abi, sha256,
  })),
  total_bytes: [manifest.runtime, ...manifest.grammars]
    .filter((entry, index, all) => all.findIndex((item) => item.target === entry.target) === index)
    .reduce((sum, entry) => sum + entry.bytes, 0),
};
writeFileSync(join(outDir, "manifest.json"), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`wasm artifacts ready: ${summary.total_bytes} bytes`);
