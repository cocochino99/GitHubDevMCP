import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

const redirect = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-v2-acceptance";
const jsonHeaders = { "content-type": "application/json" };
const formHeaders = { "content-type": "application/x-www-form-urlencoded" };

export async function readAuthorizationCallback(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/);
  assert.equal(response.headers.get("location"), null);
  const html = await response.text();
  const link = /<a id="oauth-continue" href="([^"]+)">/.exec(html)?.[1];
  assert.ok(link, "The authorization page must offer a continue link");
  assert.ok(html.includes(`<meta http-equiv="refresh" content="0;url=${link}">`),
    "The automatic and manual destinations must match");
  return new URL(link.replaceAll("&amp;", "&"));
}

export async function authorize(fetcher, pin) {
  const registration = await fetcher("/register", {
    method: "POST", headers: jsonHeaders,
    body: JSON.stringify({ client_name: "V2 acceptance", redirect_uris: [redirect] }),
  });
  assert.equal(registration.status, 201);
  const { client_id, client_secret } = await registration.json();
  const code_verifier = randomBytes(32).toString("base64url");
  const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
  const consent = await fetcher("/authorize", {
    method: "POST", headers: formHeaders, redirect: "manual",
    body: new URLSearchParams({ client_id, redirect_uri: redirect, state: "test", code_challenge,
      code_challenge_method: "S256", pin }),
  });
  const code = (await readAuthorizationCallback(consent)).searchParams.get("code");
  assert.ok(code);
  const response = await fetcher("/token", {
    method: "POST", headers: formHeaders,
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, client_secret,
      code_verifier, redirect_uri: redirect }),
  });
  assert.equal(response.status, 200);
  return (await response.json()).access_token;
}

export async function decodeRpc(response) {
  assert.equal(response.status, 200);
  const data = await response.text();
  if (!response.headers.get("content-type").includes("text/event-stream")) return JSON.parse(data);
  for (const event of data.split(/\r?\n\r?\n/)) {
    const message = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (message) {
      const rpc = JSON.parse(message);
      if ("id" in rpc) return rpc;
    }
  }
  assert.fail("The SSE stream did not contain a response.");
}

export function mcpClient(fetcher, token) {
  let id = 0;
  let session;
  const send = async (method, params, headers = {}) => {
    const response = await fetcher("/mcp", {
      method: "POST", headers: { ...jsonHeaders, accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    session = response.headers.get("mcp-session-id") ?? session;
    return decodeRpc(response);
  };
  const call = async (name, args, headers) => {
    const rpc = await send("tools/call", { name, arguments: args }, headers);
    assert.ok(rpc.result?.content?.[0]?.text, "Missing MCP text result");
    return { error: Boolean(rpc.result.isError), data: JSON.parse(rpc.result.content[0].text) };
  };
  const notify = async (method) => {
    const response = await fetcher("/mcp", {
      method: "POST", headers: { ...jsonHeaders, accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`, ...(session ? { "mcp-session-id": session } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", method }),
    });
    assert.ok(response.ok, "MCP notification was rejected");
    await response.body?.cancel();
  };
  return { send, call, notify };
}
