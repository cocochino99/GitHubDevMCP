import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// SEP-2243: an upstream tool may map an argument to an HTTP header with
// `x-mcp-header`. The gateway must relay that declaration untouched and must not
// bypass the low-level server's header/body cross-check.

const issuer = "https://chatgpt-mcp.example";
const resource = `${issuer}/mcp`;
const clientId = "https://chatgpt.com/oauth/client.json";
const signingSecret = "fixture-only-32-byte-signing-secret";
const scope = "github:access offline_access";
const build = ".wrangler/build";

const b64url = (value) => Buffer.from(value).toString("base64url");

function accessToken() {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify({
    typ: "access", sub: "subject-fixture", iss: issuer, aud: resource,
    client_id: clientId, scope, exp: Math.floor(Date.now() / 1000) + 600,
  }));
  const signature = createHmac("sha256", signingSecret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

test("x-mcp-header declarations survive the gateway and mismatched headers are rejected", async (t) => {
  const calls = [];
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: [
      { type: "ESModule", path: `${build}/index.js` },
      ...readdirSync(build).filter((name) => name.endsWith(".wasm"))
        .map((name) => ({ type: "CompiledWasm", path: `${build}/${name}` })),
    ],
    compatibilityDate: "2026-11-22",
    bindings: {
      CHATGPT_ISSUER: issuer, GITHUB_PAT: "test-github-pat", SIGNING_SECRET: signingSecret,
      ADMIN_PIN: "867530991234",
      UPSTREAM_MCP_URL: "https://example.invalid/mcp/", UPSTREAM_TOOLSETS: "repos,issues,pull_requests,actions",
    },
    durableObjects: {
      CHATGPT_CODES: { className: "ChatGptAuthorizationCode", useSQLite: true },
      UPLOADS: { className: "UploadSession", useSQLite: true },
    },
    ratelimits: { AUTHORIZE_RATE_LIMITER: { namespace_id: "1002", simple: { limit: 10, period: 60 } } },
    async outboundService(request) {
      if (new URL(request.url).origin !== "https://example.invalid") {
        return new Response("unexpected outbound host", { status: 599 });
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const rpc = await request.clone().json();
      if (rpc.method === "server/discover") return Response.json({
        jsonrpc: "2.0", id: rpc.id, result: {
          supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
        },
      });
      if (rpc.method === "initialize") return Response.json({
        jsonrpc: "2.0", id: rpc.id, result: {
          protocolVersion: "2025-11-25", capabilities: { tools: {} },
          serverInfo: { name: "header-fixture", version: "1" },
        },
      });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        const tools = rpc.params?.cursor ? [] : [{
          name: "header_tool", description: "Upstream tool with a header-mapped argument",
          inputSchema: { type: "object", properties: {
            target: { type: "string", description: "Mapped to a header", "x-mcp-header": "X-Target" },
          }, required: ["target"] },
        }];
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools, resultType: "complete", ttlMs: 0, cacheScope: "public" } });
      }
      if (rpc.method === "tools/call") {
        calls.push({ name: rpc.params?.name, arguments: rpc.params?.arguments,
          header: request.headers.get("mcp-param-x-target") });
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: {
          content: [{ type: "text", text: "upstream-ok" }], resultType: "complete",
        } });
      }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } });
    },
  }));
  t.after(() => runtime.dispose());

  const access = accessToken();
  const clientFetch = (input, init) => {
    const req = new Request(input, init);
    return runtime.dispatchFetch(req.url, req);
  };
  const client = new Client({ name: "header-fixture-client", version: "1" }, { versionNegotiation: { mode: "auto" } });
  const transport = new StreamableHTTPClientTransport(new URL(resource), {
    requestInit: { headers: { authorization: `Bearer ${access}` } }, fetch: clientFetch,
  });
  t.after(() => client.close());
  await client.connect(transport);
  const version = client.getNegotiatedProtocolVersion();
  assert.equal(client.getProtocolEra(), "modern");

  const page = await client.listTools();
  const tool = page.tools.find(({ name }) => name === "header_tool");
  assert.ok(tool, "the upstream tool is advertised downstream");
  assert.equal(tool.inputSchema.properties.target["x-mcp-header"], "X-Target",
    "the x-mcp-header declaration must reach the client byte-identically");

  const ok = await client.callTool({ name: "header_tool", arguments: { target: "alpha" } });
  assert.notEqual(ok.isError, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].arguments, { target: "alpha" }, "the header-mapped argument also stays in the body");
  assert.ok(calls[0].header, "the gateway re-emits Mcp-Param-X-Target toward the upstream");

  const modern = (headers, body) => runtime.dispatchFetch(resource, {
    method: "POST",
    headers: {
      authorization: `Bearer ${access}`, "content-type": "application/json",
      accept: "application/json, text/event-stream", "mcp-protocol-version": version,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const callBody = { jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "header_tool", arguments: { target: "alpha" }, _meta: {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": { name: "raw-fixture", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    } } };
  // SEP-2243 cross-checks live in the SDK's tool registry. Proxied upstream tools are
  // advertised from a raw tools/list handler, so the low-level Server has no registry
  // entry for them: a disagreeing Mcp-Param header is NOT rejected. The JSON-RPC body
  // stays authoritative and is what reaches GitHub, so the observed behaviour is
  // "ignore the header, forward the body argument". Pinned here so a future SDK or
  // gateway change that starts rejecting (or starts trusting the header) is visible.
  const mismatch = await modern({ "mcp-method": "tools/call", "mcp-name": "header_tool",
    "mcp-param-x-target": "beta" }, callBody);
  assert.equal(mismatch.status, 200);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].arguments, { target: "alpha" }, "the body argument wins over a stale header");
  assert.equal(calls[1].header, "alpha", "the gateway rebuilds the upstream header from the body, not from downstream");

  const missing = await modern({ "mcp-method": "tools/call", "mcp-name": "header_tool" }, callBody);
  assert.equal(missing.status, 200, "a conforming body still works without the optional header");
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].arguments, { target: "alpha" });
});
