import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, Server, ProtocolError, ProtocolErrorCode, type Tool, type CallToolResult } from "@modelcontextprotocol/server";
import { executeLocalTool, localToolCatalog } from "./v2/mcp";
import { VERSION } from "./v2/limits";
import { CHATGPT_SCOPE } from "./chatgpt-oauth";

type LocalEnv = Parameters<typeof executeLocalTool>[2];
type Env = LocalEnv & {
  CHATGPT_ISSUER?: string;
  UPSTREAM_MCP_URL?: string;
  UPSTREAM_TOOLS?: string;
  UPSTREAM_TOOLSETS?: string;
};

const upstreamDefault = "https://api.githubcopilot.com/mcp/";
const scope = [{ type: "oauth2", scopes: [CHATGPT_SCOPE] }];
const safeVersions = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]);
const unavailable = "GitHub Remote MCP is temporarily unavailable. The local development tools remain independent; refresh the tool catalog to retry.";

function oauthTool(tool: Tool): Tool {
  return { ...tool, _meta: { ...tool._meta, securitySchemes: scope }, securitySchemes: scope } as Tool;
}

function errorResult(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }) }] };
}

/** One independently negotiated upstream connection per operation. Never copy downstream
 * token, version, session, routing or Accept headers. Never retry a mutating call here. */
async function withUpstream<T>(env: Env, action: (client: Client) => Promise<T>): Promise<T> {
  const url = new URL(env.UPSTREAM_MCP_URL || upstreamDefault);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid upstream URL");
  const headers = new Headers({ authorization: `Bearer ${env.GITHUB_PAT}` });
  if (env.UPSTREAM_TOOLS?.trim()) headers.set("x-mcp-tools", env.UPSTREAM_TOOLS.trim());
  if (env.UPSTREAM_TOOLSETS?.trim()) headers.set("x-mcp-toolsets", env.UPSTREAM_TOOLSETS.trim());
  // Never send the configured credential to a redirect destination. Workers rejects
  // redirect: "error" (edge only allows follow|manual), so use manual: a 3xx is then
  // surfaced as an error response instead of being followed with the Authorization header.
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers, redirect: "manual" },
  });
  const client = new Client({ name: "githubdevmcp-chatgpt-upstream", version: VERSION }, {
    versionNegotiation: { mode: "auto" },
    enforceStrictCapabilities: true,
  });
  try {
    await client.connect(transport, { timeout: 10000 });
    const version = client.getNegotiatedProtocolVersion();
    console.info("chatgpt-upstream-negotiated", JSON.stringify({
      version: version && safeVersions.has(version) ? version : "other",
      era: client.getProtocolEra() ?? "unknown",
    }));
    return await action(client);
  } finally {
    try { await transport.terminateSession(); } catch { /* cleanup failure must not mask result */ }
    await client.close().catch(() => {});
  }
}

/** Authenticated entry: caller has already validated OAuth issuer/audience/scope.
 * SDK owns wire validation, protocol discovery, framing and legacy initialization.
 * No upstream availability requirement for initialization or local tools/call. */
export async function serveChatGptMcp(request: Request, env: Env, subject: string | undefined): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== env.CHATGPT_ISSUER && origin !== "https://chatgpt.com") {
    return new Response("Forbidden origin", { status: 403 });
  }
  const local = localToolCatalog(Boolean(env.UPLOADS)).map(tool => oauthTool({
    ...tool, inputSchema: tool.inputSchema as Tool["inputSchema"],
  }));
  const localNames = new Set(local.map(tool => tool.name));
  const handler = createMcpHandler(() => {
    const server = new Server({ name: "githubdevmcp-chatgpt", version: VERSION }, {
      capabilities: { tools: {} },
      instructions: "Local V2/V3 development tools are independent of GitHub Remote MCP. If the catalog reports a partial upstream outage, refresh discovery later.",
    });
    server.setRequestHandler("tools/list", async ({ params }) => {
      if (params?.cursor !== undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "No further catalog page");
      try {
        // SDK aggregates upstream pages and validates the response envelope.
        const official = await withUpstream(env, client => client.listTools(undefined, { timeout: 10000 }));
        const seen = new Set(localNames);
        const merged = [...local];
        for (const tool of official.tools) {
          if (seen.has(tool.name)) continue;
          seen.add(tool.name);
          merged.push(oauthTool(tool));
        }
        console.info("chatgpt-catalog", JSON.stringify({ local: local.length, official: merged.length - local.length, partial: false }));
        return { tools: merged };
      } catch (error) {
        // Error name plus a bounded SDK detail; never request headers or bodies.
        console.info("chatgpt-catalog-error", JSON.stringify({ name: (error as Error)?.name ?? "unknown",
          detail: String((error as Error)?.message ?? "").slice(0, 160) }));
        console.info("chatgpt-catalog", JSON.stringify({ local: local.length, official: 0, partial: true }));
        // Visible even on clients which discard result metadata. No synthetic tool.
        return {
          tools: local.map(tool => ({ ...tool, description: `${tool.description ?? ""}\n${unavailable}` })),
          _meta: { "githubdevmcp/upstream": "unavailable", "githubdevmcp/partial": true },
        };
      }
    });
    server.setRequestHandler("tools/call", async ({ params }) => {
      if (localNames.has(params.name)) {
        const started = performance.now();
        const result = await executeLocalTool(params.name, params.arguments, env, subject);
        const text = JSON.stringify(result.value) ?? "null";
        console.info("chatgpt-mcp", JSON.stringify({ tool: params.name, ok: !result.isError,
          response_bytes: new TextEncoder().encode(text).byteLength, elapsed_ms: Math.round(performance.now() - started) }));
        return { content: [{ type: "text", text }], ...(result.isError ? { isError: true } : {}) };
      }
      // Reserved local name must not be routed upstream when uploads are unavailable.
      if (localToolCatalog(true).some(tool => tool.name === params.name)) {
        return errorResult("local_tool_unavailable", "Local tool is unavailable for this deployment.");
      }
      try {
        return await withUpstream(env, async client => {
          const catalog = await client.listTools(undefined, { timeout: 10000 });
          if (!catalog.tools.some(tool => tool.name === params.name)) {
            return errorResult("unknown_tool", "The requested official tool is not advertised by GitHub Remote MCP.");
          }
          // Do not copy downstream _meta or authentication into upstream arguments.
          return client.callTool({ name: params.name, arguments: params.arguments }, { timeout: 60000 });
        });
      } catch (error) {
        console.info("chatgpt-upstream-call", JSON.stringify({ ok: false,
          name: (error as Error)?.name ?? "unknown",
          detail: String((error as Error)?.message ?? "").slice(0, 160) }));
        return errorResult("upstream_unavailable", "GitHub Remote MCP did not complete the call. A write may have reached GitHub; verify state before retrying.");
      }
    });
    return server;
  }, { legacy: "stateless" });
  const response = await handler.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
