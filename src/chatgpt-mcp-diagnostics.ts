/** Closed vocabulary only: never log headers, bodies, identifiers or tool arguments. */
const methods = new Set(["initialize", "notifications/initialized", "server/discover",
  "tools/list", "tools/call", "ping", "resources/list", "prompts/list"]);
const versions = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]);
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function version(value: unknown) {
  return value == null ? "absent" : typeof value === "string" && versions.has(value) ? value : "other";
}
export function chatGptRequestFacts(request: Request, body: ArrayBuffer | undefined) {
  let shape = "empty", rpcMethod: unknown, bodyVersion: unknown;
  if (body?.byteLength) {
    if (body.byteLength > 2 * 1024 * 1024) shape = "oversize";
    else try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      shape = Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed;
      if (record(parsed)) {
        rpcMethod = parsed.method;
        if (record(parsed.params)) {
          const meta = parsed.params._meta;
          bodyVersion = record(meta) ? meta["io.modelcontextprotocol/protocolVersion"] : undefined;
          if (bodyVersion === undefined && rpcMethod === "initialize") bodyVersion = parsed.params.protocolVersion;
        }
      }
    } catch { shape = "invalid_json"; }
  }
  const accepts = (request.headers.get("accept") ?? "").toLowerCase().split(",")
    .map((entry) => entry.split(";")[0]?.trim());
  const media = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  return {
    httpMethod: ["POST", "GET", "DELETE", "HEAD", "OPTIONS"].includes(request.method) ? request.method : "other",
    method: typeof rpcMethod === "string" && methods.has(rpcMethod) ? rpcMethod : "other",
    requestShape: shape,
    protocolHeader: version(request.headers.get("mcp-protocol-version")),
    protocolBody: version(bodyVersion),
    acceptsJson: accepts.includes("application/json"),
    acceptsSse: accepts.includes("text/event-stream"),
    hasAccept: request.headers.has("accept"),
    contentType: !media ? "absent" : media === "application/json" ? "json" : "other",
    hasMcpMethod: request.headers.has("mcp-method"),
    hasMcpName: request.headers.has("mcp-name"),
    hasSession: request.headers.has("mcp-session-id"),
  };
}
