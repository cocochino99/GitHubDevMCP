/**
 * Workerd probe used by test/wasm-workerd.test.mjs.
 *
 * It is NOT deployed: `wrangler dev` builds this entry with the same
 * CompiledWasm rules as the production Worker and serves it from a local
 * workerd isolate, which lets the test suite prove that the real grammar
 * modules parse, query, encode positions, and release resources outside Node.
 */
import { extractFileOutline } from "../../src/v3/parser";
import { detectLanguage } from "../../src/v3/queries";
import { engineCounters, parseWithTree, treeSitterStatus } from "../../src/v3/wasm-loader";
import { bootstrapTreeSitter } from "../../src/v3/wasm-bootstrap";
import type { SupportedLanguage } from "../../src/v3/types";

bootstrapTreeSitter();

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return json({ status: "ok", parser: treeSitterStatus(), counters: engineCounters });
    }
    if (url.pathname === "/counters") {
      return json(engineCounters);
    }
    if (url.pathname === "/parse" && request.method === "POST") {
      const body = await request.json() as { language?: SupportedLanguage; path?: string; text?: string };
      const language = body.language ?? (body.path ? detectLanguage(body.path) : null);
      if (!language) return json({ error: "unsupported_language" }, 400);
      const started = Date.now();
      try {
        if (body.path === undefined || body.text === undefined) return json({ error: "path_and_text_required" }, 400);
        const outline = await extractFileOutline({
          path: body.path,
          commit_sha: "0".repeat(40),
          blob_sha: "1".repeat(40),
          language,
          text: body.text,
        });
        return json({ ...outline, elapsed_ms: Date.now() - started, counters: engineCounters });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 500);
      }
    }
    if (url.pathname === "/query" && request.method === "POST") {
      const body = await request.json() as { language?: SupportedLanguage; text?: string; query?: string };
      if (!body.language || body.text === undefined || !body.query) return json({ error: "invalid" }, 400);
      try {
        const started = Date.now();
        const captures = await parseWithTree(body.language, body.text, ({ root, query }) =>
          query(body.query!).captures(root).map((capture) => ({
            name: capture.name,
            type: capture.node.type,
            start_index: capture.node.startIndex,
            end_index: capture.node.endIndex,
            start_row: capture.node.startPosition.row,
            start_column: capture.node.startPosition.column,
            text: capture.node.text.slice(0, 120),
          })));
        return json({ captures, elapsed_ms: Date.now() - started, counters: engineCounters });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 500);
      }
    }
    return json({ error: "not_found" }, 404);
  },
};
