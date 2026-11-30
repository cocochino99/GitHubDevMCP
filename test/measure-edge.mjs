import { readFileSync } from "node:fs";

const BASE = process.env.PROBE_BASE ?? "http://127.0.0.1:8795";
const NL = String.fromCharCode(10);

const python = Array.from({ length: 900 }, (_, i) =>
  `def handler_${i}(payload: dict) -> dict:${NL}    value = payload.get("k${i}", ${i})${NL}    return {"v": value}${NL}`,
).join("");
const rust = Array.from({ length: 700 }, (_, i) =>
  `pub fn step_${i}(input: i64) -> i64 { input + ${i} }${NL}`,
).join("");
const tsx = Array.from({ length: 400 }, (_, i) =>
  `export const Row${i} = (p: { id: number }) => <div className="row">{p.id}</div>;${NL}`,
).join("");

const cases = [
  { language: "python", path: "miku_daemon/ui.py", text: python, bytes: Buffer.byteLength(python) },
  { language: "typescript", path: "src/v3/parser.ts", text: readFileSync("src/v3/parser.ts", "utf8") },
  { language: "tsx", path: "web/Rows.tsx", text: tsx, bytes: Buffer.byteLength(tsx) },
  { language: "javascript", path: "scripts/verify.mjs", text: readFileSync("scripts/verify.mjs", "utf8") },
  { language: "rust", path: "native/body3/src/runtime.rs", text: rust, bytes: Buffer.byteLength(rust) },
];

const results = [];
for (const item of cases) {
  const sizes = [];
  let last;
  for (let round = 0; round < 3; round++) {
    const response = await fetch(`${BASE}/parse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ language: item.language, path: item.path, text: item.text }),
    });
    const json = await response.json();
    if (!response.ok) throw new Error(`${item.language}: ${JSON.stringify(json)}`);
    sizes.push(json.elapsed_ms);
    last = json;
  }
  results.push({
    language: item.language,
    bytes: item.bytes ?? Buffer.byteLength(item.text),
    symbols: last.symbols.length,
    diagnostics: last.diagnostics.length,
    ms: sizes,
    median_ms: sizes.slice().sort((a, b) => a - b)[1],
  });
}
console.log(JSON.stringify(results, null, 2));
