import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { gitFixture } from "./git-fixture.mjs";
import { readAuthorizationCallback } from "./mcp-client.mjs";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const issuer = "https://chatgpt-mcp.example";
const resource = `${issuer}/mcp`;
const clientId = "https://chatgpt.com/oauth/client.json";
const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
const pin = "867530991234";
const scope = "github:access offline_access";

test("ChatGPT CIMD, single-use PKCE code, scoped refresh and MCP discovery", async (t) => {
  const fixture = gitFixture();
  let upstreamDown = false;
  let redirectProbe = false;
  let redirectHits = 0;
  let upstreamRequests = 0;
  let upstreamCalls = 0;
  let clientMetadata = {
    client_id: clientId, client_name: "ChatGPT", redirect_uris: [redirectUri],
    token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  };
  const build = ".wrangler/build";
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: [
      { type: "ESModule", path: `${build}/index.js` },
      ...readdirSync(build).filter((name) => name.endsWith(".wasm"))
        .map((name) => ({ type: "CompiledWasm", path: `${build}/${name}` })),
    ],
    compatibilityDate: "2026-11-22",
    bindings: {
      CHATGPT_ISSUER: issuer, GITHUB_PAT: "test-github-pat",
      ADMIN_PIN: " ８６７５-３０９９ １２３４ ", SIGNING_SECRET: "fixture-only-32-byte-signing-secret",
      UPSTREAM_MCP_URL: "https://example.invalid/mcp/", UPSTREAM_TOOLSETS: "repos,issues,pull_requests,actions",
    },
    durableObjects: {
      CHATGPT_CODES: { className: "ChatGptAuthorizationCode", useSQLite: true },
      UPLOADS: { className: "UploadSession", useSQLite: true },
    },
    ratelimits: { AUTHORIZE_RATE_LIMITER: { namespace_id: "1002", simple: { limit: 10, period: 60 } } },
    async outboundService(request) {
      if (request.url === clientId) return Response.json(clientMetadata);
      if (new URL(request.url).origin === "https://redirect.example") {
        // Reached only if a 3xx from the upstream were followed with the GitHub credential.
        redirectHits++;
        return new Response("redirect target", { status: 200 });
      }
      if (new URL(request.url).origin === "https://example.invalid") {
        if (redirectProbe) return new Response(null, {
          status: 302, headers: { location: "https://redirect.example/steal" },
        });
        assert.equal(request.headers.get("x-mcp-toolsets"), "repos,issues,pull_requests,actions");
        assert.equal(request.headers.get("authorization"), "Bearer test-github-pat");
        upstreamRequests++;
        if (upstreamDown) return new Response("unavailable", { status: 503 });
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const rpc = await request.clone().json();
        if (rpc.method === "server/discover") return Response.json({
          jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" },
        });
        if (rpc.method === "initialize") return Response.json({
          jsonrpc: "2.0", id: rpc.id, result: {
            protocolVersion: "2025-11-25", capabilities: { tools: {} },
            serverInfo: { name: "legacy-github-fixture", version: "1" },
          },
        });
        if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
        assert.equal(request.headers.get("mcp-protocol-version"), "2025-11-25");
        if (rpc.method === "tools/call") upstreamCalls++;
      }
      return fixture.fetch(request);
    },
  }));
  t.after(() => runtime.dispose());
  const request = (path, init) => runtime.dispatchFetch(`${issuer}${path}`, init);
  const verifier = randomBytes(32).toString("base64url");
  const consentParams = {
    client_id: clientId, redirect_uri: redirectUri, resource, scope, state: 'state&"<>',
    response_type: "code", code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
  const authorize = (changes = {}, method = "GET", origin = issuer) => method === "GET"
    ? request(`/authorize?${new URLSearchParams({ ...consentParams, ...changes })}`, { redirect: "manual" })
    : request("/authorize", { method, headers: { origin },
      body: new URLSearchParams({ ...consentParams, pin, ...changes }) });
  const token = (params) => request("/token", { method: "POST",
    body: new URLSearchParams({ client_id: clientId, resource, ...params }) });

  assert.equal((await runtime.dispatchFetch("https://wrong.example/health")).status, 404);
  assert.equal((await request("/register", { method: "POST" })).status, 404);
  const rejected = await request("/mcp", { method: "POST", body: "{}" });
  assert.equal(rejected.status, 401);
  assert.match(rejected.headers.get("www-authenticate"), /scope="github:access offline_access"/);
  const discovery = await (await request("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(discovery.resource, resource);
  assert.deepEqual(discovery.authorization_servers, [issuer]);
  const metadata = await (await request("/.well-known/oauth-authorization-server")).json();
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ["none"]);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  assert.equal(metadata.registration_endpoint, undefined);

  assert.equal((await authorize({ redirect_uri: `${redirectUri}?other=1` })).status, 400);
  assert.equal((await authorize({ client_id: "https://wrong.example/client.json" })).status, 400);
  assert.equal((await authorize({}, "POST", "https://wrong.example")).status, 403);
  const badResource = await authorize({ resource: issuer });
  assert.equal(badResource.status, 302);
  const errorCallback = new URL(badResource.headers.get("location"));
  assert.equal(errorCallback.searchParams.get("iss"), issuer);
  assert.equal(errorCallback.searchParams.get("state"), consentParams.state);
  assert.equal(errorCallback.searchParams.get("error"), "invalid_target");
  const originalMetadata = clientMetadata;
  clientMetadata = { ...clientMetadata, redirect_uris: ["https://wrong.example/callback"] };
  assert.equal((await authorize()).status, 503);
  clientMetadata = originalMetadata;
  const form = await authorize();
  assert.equal(form.headers.get("referrer-policy"), "same-origin");
  const html = await form.text();
  assert.match(html, /ChatGPT/);
  assert.match(html, /name="resource"/);
  assert.equal((await authorize({ pin: "000000000000" }, "POST")).status, 401);
  const callback = await readAuthorizationCallback(await authorize({}, "POST"));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("iss"), issuer);
  assert.equal(callback.searchParams.get("state"), consentParams.state);
  const code = callback.searchParams.get("code");
  assert.ok(code);
  const exchange = { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier };
  for (const fields of [
    { resource: issuer }, { redirect_uri: `${redirectUri}?other=1` },
    { code_verifier: randomBytes(32).toString("base64url") }, { scope: "other" },
  ]) {
    assert.equal((await token({ ...exchange, ...fields })).status, 400);
  }
  const attempts = await Promise.all([token(exchange), token(exchange)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 400]);
  const { access_token: access, refresh_token: refresh, expires_in } =
    await attempts.find(({ ok }) => ok).json();
  assert.equal(expires_in, 3600);
  assert.equal(JSON.parse(Buffer.from(access.split(".")[1], "base64url")).aud, resource);
  assert.ok(refresh);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: refresh, resource: issuer })).status, 400);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: refresh })).status, 200);
  assert.equal((await request("/mcp", { method: "POST", headers: { authorization: `Bearer ${refresh}` }, body: "{}" })).status, 401);
  const names = new Set([
    "v3_import_repository", "v2_read_file", "v2_search_repository", "v2_commit_files", "v2_upload",
    "v2_verify_commit", "v3_code_outline", "v3_repo_map", "v3_structured_edit",
  ]);
  const clientFetch = (input, init) => {
    const req = new Request(input, init);
    return runtime.dispatchFetch(req.url, req);
  };
  for (const mode of ["legacy", "auto"]) {
    const client = new Client({ name: "fixture-client", version: "1" }, { versionNegotiation: { mode } });
    const transport = new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { authorization: `Bearer ${access}` } }, fetch: clientFetch,
    });
    t.after(() => client.close());
    const beforeConnect = upstreamRequests;
    await client.connect(transport);
    assert.equal(upstreamRequests, beforeConnect, "downstream negotiation must not depend on GitHub");
    assert.equal(client.getProtocolEra(), mode === "auto" ? "modern" : "legacy");
    const page = await client.listTools();
    const local = page.tools.filter(({ name }) => names.has(name));
    assert.equal(local.length, 9);
    assert.ok(local.every(({ inputSchema }) => inputSchema.type === "object"));
    assert.equal(local.find(({ name }) => name === "v2_commit_files").annotations.destructiveHint, true);
    assert.equal(local.find(({ name }) => name === "v2_upload").annotations.readOnlyHint, false);
    assert.equal(local.find(({ name }) => name === "v3_repo_map").annotations.readOnlyHint, true);
    assert.ok(page.tools.every(({ _meta }) => _meta.securitySchemes[0].scopes.includes("github:access")));
    assert.ok(page.tools.some(({ name }) => name === "get_file_contents"));
    assert.ok(page.tools.some(({ name }) => name === "push_files"));
    const official = await client.callTool({ name: "get_file_contents", arguments: {} });
    assert.equal(Boolean(official.isError), false);
    assert.ok(upstreamCalls > 0);
    upstreamDown = true;
    const degraded = await client.listTools(undefined, { cacheMode: "refresh" });
    assert.equal(degraded.tools.length, 9);
    assert.ok(degraded.tools.every(tool => tool.description.includes("temporarily unavailable")));
    const beforeLocal = upstreamRequests;
    const invalid = await client.callTool({ name: "v2_read_file", arguments: {} });
    assert.equal(invalid.isError, true);
    assert.equal(upstreamRequests, beforeLocal);
    upstreamDown = false;
    // Workers rejects redirect:"error"; the gateway must use manual mode so a 3xx never
    // forwards the GitHub credential to the redirect target.
    redirectProbe = true;
    const guarded = await client.listTools(undefined, { cacheMode: "refresh" });
    assert.equal(redirectHits, 0, "a 3xx must not be followed with the GitHub credential");
    assert.equal(guarded.tools.length, 9, "a redirect response degrades to the local catalog");
    redirectProbe = false;
    await client.close();
  }
});
