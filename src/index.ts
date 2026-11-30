import { addTools, handleLocal, listRequest, parseRpc } from "./v2/mcp";
import { VERSION } from "./v2/limits";
import { chatGptRequestFacts } from "./chatgpt-mcp-diagnostics";
import { serveChatGptMcp } from "./chatgpt-mcp";
import { UploadSession } from "./v2/upload";
import { bootstrapTreeSitter, treeSitterHealth } from "./v3/wasm-bootstrap";
import {
  CHATGPT_ACCESS_TTL, CHATGPT_CLIENT, CHATGPT_CODE_TTL, CHATGPT_REDIRECT,
  CHATGPT_REFRESH_TTL, CHATGPT_SCOPE, CHATGPT_SCOPES, OFFLINE_SCOPE,
  ChatGptAuthorizationCode, chatGptScope, normalizeChatGptPin, validateChatGptClient,
} from "./chatgpt-oauth";

export { ChatGptAuthorizationCode, UploadSession };

// Registers the pinned WebAssembly.Module grammars before any request is served.
bootstrapTreeSitter();

interface Env {
  GITHUB_PAT: string;
  ADMIN_PIN: string;
  SIGNING_SECRET: string;
  UPSTREAM_MCP_URL?: string;
  UPSTREAM_TOOLS?: string;
  UPSTREAM_TOOLSETS?: string;
  GEMINI_DIAGNOSTICS?: string;
  UPLOADS?: DurableObjectNamespace<UploadSession>;
  CHATGPT_ISSUER?: string;
  CHATGPT_CODES?: DurableObjectNamespace<ChatGptAuthorizationCode>;
  ALLOWED_REDIRECT_PREFIX?: string;
  AUTHORIZE_RATE_LIMITER?: {
    limit(options: { key: string }): Promise<{ success: boolean }>;
  };
}

type TokenPayload = {
  typ: "auth_code" | "access" | "refresh";
  sub?: string;
  client_id?: string;
  redirect_uri?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  scope?: string;
  iss?: string;
  aud?: string;
  iat: number;
  exp: number;
  jti: string;
};

const DEFAULT_SCOPE = "repo read:org gist project issues pull_requests";
const DEFAULT_REDIRECT_PREFIX =
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-";
const GOOGLE_REDIRECT_HOSTS = new Set([
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
]);
const DEFAULT_UPSTREAM_MCP_URL = "https://api.githubcopilot.com/mcp/";
const AUTH_CODE_TTL_SECONDS = 600;
const TOKEN_TTL_SECONDS = 315_360_000;
const AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS = 60;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Session-Id, Last-Event-ID, Mcp-Protocol-Version, Mcp-Method, Mcp-Name",
  "Access-Control-Expose-Headers":
    "Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate",
};

const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  "accept",
  "mcp-session-id",
  "last-event-id",
  "mcp-protocol-version",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * GitHub MCP returns text files as a status TextContent block plus an
 * EmbeddedResource block. Gemini currently drops the resource block, leaving
 * only "successfully downloaded text file". Flatten textual resources into
 * ordinary TextContent so the model receives the file body.
 */
export function normalizeGitHubMcpContent(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeGitHubMcpContent);
  }
  if (!isRecord(value)) return value;

  if (
    value.type === "resource" &&
    isRecord(value.resource) &&
    typeof value.resource.text === "string"
  ) {
    return { type: "text", text: value.resource.text };
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      normalizeGitHubMcpContent(child),
    ]),
  );
}

export function normalizeGitHubMcpJson(text: string): string {
  try {
    return JSON.stringify(normalizeGitHubMcpContent(JSON.parse(text)));
  } catch {
    return text;
  }
}

export function normalizeGitHubMcpSseLine(line: string): string {
  const hasNewline = line.endsWith("\n");
  const hasCarriageReturn = line.endsWith("\r\n");
  const body = line.replace(/\r?\n$/, "");
  if (!body.startsWith("data:")) return line;

  const data = body.slice(5).trimStart();
  if (!data || data === "[DONE]") return line;

  try {
    const normalized = normalizeGitHubMcpJson(data);
    const ending = hasNewline ? (hasCarriageReturn ? "\r\n" : "\n") : "";
    return `data: ${normalized}${ending}`;
  } catch {
    return line;
  }
}

function normalizeSseStream(
  stream: ReadableStream<Uint8Array>,
  enhanceToolList?: (value: unknown) => unknown,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let event: string[] = [];
  let eventBytes = 0;
  let overflow = false;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>) => {
    const data = event.filter((line) => line.startsWith("data:"));
    if (data.length) {
      try {
        const json = JSON.parse(data.map((line) => line.slice(5).replace(/^ /, "").replace(/\r?\n$/, "")).join("\n"));
        const enriched = enhanceToolList?.(json) ?? json;
        if (json !== enriched) {
          let first = true;
          event = event.flatMap((line) => {
            if (!line.startsWith("data:")) return [line];
            if (!first) return [];
            first = false;
            return [`data: ${JSON.stringify(normalizeGitHubMcpContent(enriched))}${line.match(/\r?\n$/)?.[0] ?? ""}`];
          });
        }
      } catch {
        // Preserve non-JSON event data.
      }
    }
    for (const line of event) controller.enqueue(encoder.encode(line));
    event = [];
    eventBytes = 0;
  };
  const write = (line: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!enhanceToolList) {
      controller.enqueue(encoder.encode(normalizeGitHubMcpSseLine(line)));
    } else if (line === "\n" || line === "\r\n") {
      emit(controller);
      controller.enqueue(encoder.encode(line));
      overflow = false;
    } else if (overflow || eventBytes + line.length > 4 * 1024 * 1024) {
      emit(controller);
      overflow = true;
      controller.enqueue(encoder.encode(line));
    } else {
      event.push(line);
      eventBytes += line.length;
    }
  };

  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline + 1);
          buffer = buffer.slice(newline + 1);
          write(line, controller);
          newline = buffer.indexOf("\n");
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer) write(buffer, controller);
        emit(controller);
      },
    }),
  );
}

function json(data: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { ...init, headers });
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function base64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? encoder.encode(bytes) : bytes;
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64urlDecode(value: string): Uint8Array {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(
    Math.ceil(value.length / 4) * 4,
    "=",
  );
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function createSignedToken(
  env: Env,
  claims: Omit<TokenPayload, "iat" | "exp" | "jti">,
  ttlSeconds: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    ...claims,
    iat: now,
    exp: now + ttlSeconds,
    jti: crypto.randomUUID(),
  };
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(payload));
  const unsigned = `${header}.${body}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(unsigned),
  );
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

async function verifySignedToken(
  env: Env,
  token: string,
  expectedType?: TokenPayload["typ"],
): Promise<TokenPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed token");
  const [header, body, signature] = parts;
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    Uint8Array.from(base64urlDecode(signature)).buffer,
    encoder.encode(`${header}.${body}`),
  );
  if (!valid) throw new Error("Invalid token signature");

  const parsedHeader = JSON.parse(decoder.decode(base64urlDecode(header))) as {
    alg?: string;
  };
  if (parsedHeader.alg !== "HS256") throw new Error("Unsupported token algorithm");

  const payload = JSON.parse(
    decoder.decode(base64urlDecode(body)),
  ) as TokenPayload;
  if (!payload.typ || !payload.exp || payload.exp <= Date.now() / 1000) {
    throw new Error("Expired token");
  }
  if (expectedType && payload.typ !== expectedType) {
    throw new Error("Unexpected token type");
  }
  return payload;
}

async function sha256(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(value),
  )));
}

async function safelyEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)]);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

async function clientSecretFor(env: Env, clientId: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.SIGNING_SECRET),
    encoder.encode(`client-secret:${clientId}`),
  );
  return base64url(new Uint8Array(signature));
}

async function verifyClientSecret(
  env: Env,
  clientId: string,
  secret: string,
): Promise<boolean> {
  return safelyEqual(secret, await clientSecretFor(env, clientId));
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[char] ?? char,
  );
}

const AUTHORIZATION_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function isAllowedRedirect(env: Env, redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    const prefix = env.ALLOWED_REDIRECT_PREFIX || DEFAULT_REDIRECT_PREFIX;
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return false;
    if (prefix === DEFAULT_REDIRECT_PREFIX) {
      return !url.port && GOOGLE_REDIRECT_HOSTS.has(url.hostname) &&
        /^\/(?:r\/user_bound_custom-mcp-|a\/)[A-Za-z0-9_-]+$/.test(url.pathname);
    }
    const allowed = new URL(prefix);
    return (
      url.origin === allowed.origin &&
      url.pathname.startsWith(allowed.pathname)
    );
  } catch {
    return false;
  }
}

function hasValidPkce(params: URLSearchParams): boolean {
  const challenge = params.get("code_challenge") ?? "";
  const method = params.get("code_challenge_method") ?? "";
  return method === "S256" && /^[A-Za-z0-9_-]{43,128}$/.test(challenge);
}

async function enforceAuthorizeRateLimit(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!env.AUTHORIZE_RATE_LIMITER) return null;

  const clientIp =
    request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  try {
    const outcome = await env.AUTHORIZE_RATE_LIMITER.limit({
      key: `${clientIp}:authorize`,
    });
    if (outcome.success) return null;
  } catch (error) {
    console.error("Authorize rate limiter failed", error);
    return new Response("Authorization temporarily unavailable", {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return new Response("Too many authorization attempts. Try again later.", {
    status: 429,
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "retry-after": String(AUTHORIZE_RATE_LIMIT_PERIOD_SECONDS),
      "x-content-type-options": "nosniff",
    },
  });
}

function prefersEnglish(request: Request): boolean {
  const acceptLanguage = request.headers.get("accept-language")?.toLowerCase();
  if (!acceptLanguage) return false;
  return !acceptLanguage.includes("zh");
}

function authorizationComplete(target: URL, english: boolean, chatgpt = false): Response {
  // Chromium applies form-action to the redirect chain of a form POST.
  // Commit a same-origin document before starting a new top-level navigation.
  const destination = escapeHtml(target.href);
  const title = english ? "Authorization complete" : "授权成功";
  const client = chatgpt ? "ChatGPT" : "Gemini";
  const status = english ? `Returning to ${client}…` : `正在返回 ${client}…`;
  const next = english ? `Continue to ${client}` : `继续前往 ${client}`;
  return new Response(`<!doctype html>
<html lang="${english ? "en" : "zh-CN"}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  <meta http-equiv="refresh" content="0;url=${destination}">
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p>${status}</p>
    <p><a id="oauth-continue" href="${destination}">${next}</a></p>
  </main>
</body>
</html>`, {
    headers: { ...AUTHORIZATION_HEADERS, "content-type": "text/html; charset=utf-8" },
  });
}

function authorizationPage(
  params: URLSearchParams,
  error = "",
  english = false,
  chatgpt = false,
): string {
  const values = {
    client_id: params.get("client_id") ?? "",
    redirect_uri: params.get("redirect_uri") ?? "",
    state: params.get("state") ?? "",
    code_challenge: params.get("code_challenge") ?? "",
    code_challenge_method: params.get("code_challenge_method") ?? "S256",
    scope: params.get("scope") || DEFAULT_SCOPE,
    ...(chatgpt ? {
      resource: params.get("resource") ?? "",
      response_type: "code",
    } : {}),
  };
  const client = chatgpt ? "ChatGPT" : "Gemini";
  const copy = english
    ? {
        lang: "en",
        title: `Authorize ${client} GitHub MCP`,
        description: chatgpt
          ? "Enter the authorization PIN with at least 12 digits. ChatGPT can read and change GitHub data using the permissions of the configured GitHub token."
          : "Enter the 12-digit authorization PIN generated during deployment. Once authorized, Gemini can invoke your GitHub Remote MCP tools.",
        hint: chatgpt ? "If the connection expires, restart the connector flow in ChatGPT."
          : 'This page is valid for about 10 minutes. If you see "Session token is expired", restart the connector flow in Gemini.',
        label: "Authorization PIN",
        placeholder: chatgpt ? "At least 12 digits" : "12-digit PIN",
        submit: "Authorize and continue",
      }
    : {
        lang: "zh-CN",
        title: `授权 ${client} GitHub MCP`,
        description: chatgpt
          ? "输入至少 12 位数字的授权 PIN。ChatGPT 可在已配置 GitHub 令牌的权限范围内读取和修改 GitHub 数据。"
          : "输入部署时生成的 12 位授权 PIN。授权后，Gemini 可调用 GitHub Remote MCP 的代码、Issue 与 PR 工具。",
        hint: chatgpt ? "如连接已过期，请回到 ChatGPT 重新发起连接。"
          : "此页面约 10 分钟内有效。若提示 Session token is expired，请回到 Gemini 重新添加 Connector。",
        label: "授权 PIN",
        placeholder: chatgpt ? "输入至少 12 位数字" : "输入 12 位数字 PIN",
        submit: "授权并继续",
      };
  const errorBlock = error
    ? `<div class="error">${escapeHtml(error)}</div>`
    : "";
  return `<!doctype html>
<html lang="${copy.lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${copy.title}</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0d1117; color: #e6edf3; }
    main { width: min(420px, 100%); padding: 30px; border: 1px solid #30363d;
      border-radius: 16px; background: #161b22; box-shadow: 0 18px 50px #0008; }
    h1 { margin: 0 0 10px; font-size: 1.3rem; }
    p { margin: 0 0 20px; color: #9da7b3; line-height: 1.5; }
    .hint { margin-top: -8px; font-size: .85rem; color: #8b949e; }
    label { display: block; margin-bottom: 7px; font-size: .9rem; font-weight: 650; }
    input { width: 100%; padding: 13px; margin-bottom: 18px; border: 1px solid #3d444d;
      border-radius: 9px; background: #0d1117; color: inherit; font-size: 1rem; }
    button { width: 100%; padding: 13px; border: 0; border-radius: 9px;
      background: #238636; color: white; font-size: 1rem; font-weight: 700; cursor: pointer; }
    button:hover { background: #2ea043; }
    .error { margin-bottom: 16px; padding: 11px 12px; border: 1px solid #f85149;
      border-radius: 8px; background: #f851491a; color: #ff7b72; line-height: 1.45; }
  </style>
</head>
<body>
  <main>
    <h1>${copy.title}</h1>
    <p>${copy.description}</p>
    <p class="hint">${escapeHtml(copy.hint)}</p>
    ${errorBlock}
    <form method="post" action="/authorize">
      ${Object.entries(values)
        .map(
          ([name, value]) =>
            `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
        )
        .join("\n      ")}
      <label for="pin">${copy.label}</label>
      <input id="pin" name="pin" type="password" inputmode="numeric"
        autocomplete="one-time-code" placeholder="${copy.placeholder}" required autofocus>
      <button type="submit">${copy.submit}</button>
    </form>
  </main>
</body>
</html>`;
}

function metadataResponse(request: Request, env: Env): Response {
  const baseUrl = new URL(request.url).origin;
  return json({
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/authorize`,
    token_endpoint: `${baseUrl}/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    ...(env.CHATGPT_ISSUER ? {
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: CHATGPT_SCOPES,
    } : {
      registration_endpoint: `${baseUrl}/register`,
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    }),
  });
}

function protectedResourceResponse(request: Request, env: Env): Response {
  const baseUrl = new URL(request.url).origin;
  return json({
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    bearer_methods_supported: ["header"],
    ...(env.CHATGPT_ISSUER ? { scopes_supported: CHATGPT_SCOPES } : {}),
  });
}

async function parseBody(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    const data = await request.json<Record<string, unknown>>().catch(() => ({}));
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, String(value ?? "")]),
    );
  }
  const form = await request.formData().catch(() => new FormData());
  const result: Record<string, string> = {};
  form.forEach((value, key) => {
    result[key] = String(value);
  });
  return result;
}

function safelyDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseBasicClientCredentials(request: Request): {
  client_id?: string;
  client_secret?: string;
} {
  const header = request.headers.get("authorization") ?? "";
  if (!/^basic\s+/i.test(header)) return {};
  try {
    const decoded = atob(header.replace(/^basic\s+/i, "").trim());
    const separator = decoded.indexOf(":");
    if (separator < 0) return {};
    return {
      client_id: safelyDecodeURIComponent(decoded.slice(0, separator)),
      client_secret: safelyDecodeURIComponent(decoded.slice(separator + 1)),
    };
  } catch {
    return {};
  }
}

async function registerClient(request: Request, env: Env): Promise<Response> {
  const body = await request
    .json<Record<string, unknown>>()
    .catch(() => ({} as Record<string, unknown>));
  const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  const validRedirectUris = redirectUris.every(
    (value) => typeof value === "string" && isAllowedRedirect(env, value),
  );
  if (redirectUris.length === 0 || !validRedirectUris) {
    if (env.GEMINI_DIAGNOSTICS === "1") {
      const redirects = redirectUris.slice(0, 8).map((value) => {
        if (typeof value !== "string") return "not_string";
        try {
          const url = new URL(value);
          const host = GOOGLE_REDIRECT_HOSTS.has(url.hostname) ? url.hostname : "other";
          return [url.protocol === "https:", host, url.pathname.startsWith("/r/"), url.pathname.startsWith("/a/"),
            url.pathname.startsWith("/r/user_bound_custom-mcp-")];
        } catch {
          return "invalid_url";
        }
      });
      console.info("gemini-diagnostic", "register_rejected", Object.keys(body).length,
        redirectUris.length, JSON.stringify(redirects));
    }
    return json(
      {
        error: "invalid_client_metadata",
        error_description: "redirect_uris must contain allowed Gemini callbacks",
      },
      { status: 400 },
    );
  }
  // v2 clients opt into secret validation. Legacy mcp-client-* IDs keep the
  // public-client behavior so existing Gemini connectors survive an upgrade.
  const clientId = `mcp-client-v2-${crypto.randomUUID()}`;
  const clientSecret = await clientSecretFor(env, clientId);
  if (env.GEMINI_DIAGNOSTICS === "1") console.info("gemini-diagnostic", "register_ok", redirectUris.length);
  return json(
    {
      client_id: clientId,
      client_secret: clientSecret,
      client_secret_expires_at: 0,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
      ...(typeof body.client_name === "string"
        ? { client_name: body.client_name }
        : {}),
    },
    { status: 201, headers: { "cache-control": "no-store" } },
  );
}

async function authorizeRequest(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const english = prefersEnglish(request);
  if (request.method === "GET") {
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!isAllowedRedirect(env, redirectUri)) {
      return new Response("Unsupported redirect_uri", { status: 400 });
    }
    if (!hasValidPkce(params)) {
      return new Response("PKCE S256 code_challenge is required", {
        status: 400,
      });
    }
    return new Response(authorizationPage(params, "", english), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...AUTHORIZATION_HEADERS,
      },
    });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "GET, POST" },
    });
  }

  const rateLimited = await enforceAuthorizeRateLimit(request, env);
  if (rateLimited) return rateLimited;

  const formData = await request.formData();
  for (const [key, value] of formData.entries()) {
    params.set(key, String(value));
  }
  const pin = (params.get("pin") ?? "").replace(/\s+/g, "");
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!isAllowedRedirect(env, redirectUri)) {
    return new Response("Unsupported redirect_uri", { status: 400 });
  }
  if (!hasValidPkce(params)) {
    return new Response("PKCE S256 code_challenge is required", {
      status: 400,
    });
  }
  if (!(await safelyEqual(pin, env.ADMIN_PIN))) {
    const wrongPinMessage = english
      ? "Invalid authorization PIN. If you lost it, run gemini-github-mcp setup --pin-only in your terminal to generate a new one without interrupting existing connections."
      : "授权 PIN 不正确。如已遗失，请在终端运行 gemini-github-mcp setup --pin-only 生成新 PIN（不会中断现有连接）。";
    return new Response(authorizationPage(params, wrongPinMessage, english), {
      status: 401,
      headers: {
        "content-type": "text/html; charset=utf-8",
        ...AUTHORIZATION_HEADERS,
      },
    });
  }

  params.delete("pin");
  const code = await createSignedToken(
    env,
    {
      typ: "auth_code",
      client_id: params.get("client_id") ?? "gemini",
      redirect_uri: redirectUri,
      code_challenge: params.get("code_challenge")!,
      code_challenge_method: "S256",
      scope: params.get("scope") || DEFAULT_SCOPE,
    },
    AUTH_CODE_TTL_SECONDS,
  );
  const target = new URL(redirectUri);
  target.searchParams.set("code", code);
  const state = params.get("state");
  if (state) target.searchParams.set("state", state);
  return authorizationComplete(target, english);
}

function chatGptCallback(issuer: string, params: URLSearchParams, values: Record<string, string>): URL {
  const target = new URL(CHATGPT_REDIRECT);
  target.search = new URLSearchParams({ ...values, iss: issuer }).toString();
  const state = params.get("state");
  if (state !== null) target.searchParams.set("state", state);
  return target;
}

function chatGptSetupError(env: Env, english: boolean): string | undefined {
  if (!env.GITHUB_PAT?.trim()) return english ? "Set GITHUB_PAT as a Worker Secret." : "请在 Worker 中配置 GITHUB_PAT Secret。";
  if ((env.SIGNING_SECRET?.length ?? 0) < 32) {
    return english ? "The Worker signing key needs to be configured." : "需要配置 Worker 的签名密钥。";
  }
  if (!env.CHATGPT_CODES || !env.AUTHORIZE_RATE_LIMITER || !env.UPLOADS) {
    return english ? "The Worker runtime bindings need to be configured." : "需要配置 Worker 的运行时绑定。";
  }
  if (!/^[0-9]{12,64}$/.test(normalizeChatGptPin(env.ADMIN_PIN ?? ""))) {
    return english ? "Set ADMIN_PIN to 12–64 random digits in the Cloudflare Worker Secret settings, then reconnect."
      : "请在 Cloudflare Worker 中将 ADMIN_PIN Secret 设为 12 至 64 位随机数字，然后重新连接。";
  }
}

async function authorizeChatGpt(request: Request, env: Env, issuer: string): Promise<Response> {
  const english = prefersEnglish(request);
  // Chromium sends Origin: null on form POSTs from a no-referrer document.
  // Keep the same-origin form origin while suppressing cross-origin referrers.
  const pageHeaders = {
    ...AUTHORIZATION_HEADERS,
    "referrer-policy": "same-origin",
    "content-type": "text/html; charset=utf-8",
  };
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });
  }
  if (request.method === "POST") {
    const origin = request.headers.get("origin");
    if (origin && origin !== issuer) {
      return new Response("Invalid authorization form origin", { status: 403, headers: AUTHORIZATION_HEADERS });
    }
    const limited = await enforceAuthorizeRateLimit(request, env);
    if (limited) return limited;
  }
  const params = request.method === "GET"
    ? new URL(request.url).searchParams
    : new URLSearchParams(await parseBody(request));
  if (params.get("client_id") !== CHATGPT_CLIENT || params.get("redirect_uri") !== CHATGPT_REDIRECT) {
    return new Response("Unsupported OAuth client or redirect_uri", { status: 400, headers: AUTHORIZATION_HEADERS });
  }
  if (!(await validateChatGptClient())) {
    return new Response("ChatGPT client metadata could not be verified", { status: 503, headers: AUTHORIZATION_HEADERS });
  }
  const scope = chatGptScope(params.get("scope"));
  const aud = `${issuer}/mcp`;
  const errorCode = !scope ? "invalid_scope"
    : params.get("response_type") !== "code" ? "unsupported_response_type"
      : params.get("resource") !== aud ? "invalid_target"
        : !hasValidPkce(params) ? "invalid_request" : undefined;
  if (errorCode) {
    const callback = chatGptCallback(issuer, params, { error: errorCode });
    return request.method === "GET"
      ? new Response(null, { status: 302, headers: { ...AUTHORIZATION_HEADERS, location: callback.href } })
      : authorizationComplete(callback, english, true);
  }
  params.set("scope", scope!);
  const setupError = chatGptSetupError(env, english);
  if (setupError) {
    return new Response(setupError, {
      status: 503, headers: { ...AUTHORIZATION_HEADERS, "content-type": "text/plain; charset=utf-8" },
    });
  }
  if (request.method === "GET") {
    return new Response(authorizationPage(params, "", english, true), { headers: pageHeaders });
  }
  if (!(await safelyEqual(normalizeChatGptPin(params.get("pin") ?? ""), normalizeChatGptPin(env.ADMIN_PIN)))) {
    const message = english ? "Invalid authorization PIN." : "授权 PIN 不正确。";
    return new Response(authorizationPage(params, message, english, true), { status: 401, headers: pageHeaders });
  }
  const code = await createSignedToken(env, {
    typ: "auth_code", sub: crypto.randomUUID(), client_id: CHATGPT_CLIENT, redirect_uri: CHATGPT_REDIRECT,
    code_challenge: params.get("code_challenge")!, code_challenge_method: "S256", scope,
    iss: issuer, aud,
  }, CHATGPT_CODE_TTL);
  return authorizationComplete(chatGptCallback(issuer, params, { code }), english, true);
}

function hasChatGptClaims(claims: TokenPayload, issuer: string): boolean {
  return claims.iss === issuer && claims.aud === `${issuer}/mcp` && claims.client_id === CHATGPT_CLIENT &&
    Boolean(claims.sub) && Boolean(claims.scope?.split(" ").includes(CHATGPT_SCOPE));
}

async function chatGptTokenRequest(request: Request, env: Env, issuer: string): Promise<Response> {
  const body = await parseBody(request);
  const noStore = { "cache-control": "no-store", pragma: "no-cache" };
  const reject = (error: string, status = 400) => json({ error }, { status, headers: noStore });
  if (body.client_id !== CHATGPT_CLIENT || request.headers.has("authorization") ||
      body.client_secret || body.client_assertion || body.client_assertion_type) {
    return reject("invalid_client", 401);
  }
  const codeGrant = body.grant_type === "authorization_code";
  if (!codeGrant && body.grant_type !== "refresh_token") return reject("unsupported_grant_type");
  const audience = `${issuer}/mcp`;
  if ((codeGrant || body.resource !== undefined) && body.resource !== audience) return reject("invalid_target");
  const credential = codeGrant ? body.code : body.refresh_token;
  if (!credential) return reject("invalid_request");
  let claims: TokenPayload;
  try {
    claims = await verifySignedToken(env, credential, codeGrant ? "auth_code" : "refresh");
  } catch {
    return reject("invalid_grant");
  }
  if (!hasChatGptClaims(claims, issuer)) return reject("invalid_grant");
  if (body.scope !== undefined && chatGptScope(body.scope) !== claims.scope) return reject("invalid_scope");
  const offline = claims.scope!.split(" ").includes(OFFLINE_SCOPE);
  if (codeGrant) {
    if (body.redirect_uri !== CHATGPT_REDIRECT || claims.redirect_uri !== CHATGPT_REDIRECT ||
        claims.code_challenge_method !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(body.code_verifier ?? "") ||
        await sha256(body.code_verifier) !== claims.code_challenge) {
      return reject("invalid_grant");
    }
    if (!env.CHATGPT_CODES) return reject("server_error", 503);
    const code = env.CHATGPT_CODES.get(env.CHATGPT_CODES.idFromName(claims.jti));
    if (!(await code.redeem(claims.exp * 1_000))) return reject("invalid_grant");
  } else if (!offline) {
    return reject("invalid_grant");
  }
  const identity = {
    sub: claims.sub, client_id: CHATGPT_CLIENT, iss: issuer, aud: audience, scope: claims.scope,
  };
  const accessToken = await createSignedToken(env, { ...identity, typ: "access" }, CHATGPT_ACCESS_TTL);
  const refreshToken = codeGrant && offline
    ? await createSignedToken(env, { ...identity, typ: "refresh" }, CHATGPT_REFRESH_TTL)
    : undefined;
  return json({
    access_token: accessToken, token_type: "Bearer", expires_in: CHATGPT_ACCESS_TTL,
    scope: claims.scope, ...(refreshToken ? { refresh_token: refreshToken } : {}),
  }, { headers: noStore });
}

async function tokenRequest(request: Request, env: Env): Promise<Response> {
  const body = await parseBody(request);
  const noStore = {
    "cache-control": "no-store",
    pragma: "no-cache",
  };
  const basic = parseBasicClientCredentials(request);
  if (basic.client_id && body.client_id && basic.client_id !== body.client_id) {
    return json(
      {
        error: "invalid_client",
        error_description: "Conflicting client credentials",
      },
      { status: 401, headers: noStore },
    );
  }
  if (!body.client_id && basic.client_id) body.client_id = basic.client_id;
  if (!body.client_secret && basic.client_secret) {
    body.client_secret = basic.client_secret;
  }
  let clientId = body.client_id || "gemini";
  let scope = body.scope || DEFAULT_SCOPE;

  if (body.grant_type === "authorization_code") {
    if (!body.code) {
      return json(
        { error: "invalid_request", error_description: "Missing code" },
        { status: 400, headers: noStore },
      );
    }
    try {
      const claims = await verifySignedToken(env, body.code, "auth_code");
      if (
        body.client_id &&
        claims.client_id &&
        body.client_id !== claims.client_id
      ) {
        throw new Error("Authorization code was issued to another client");
      }
      clientId = claims.client_id || clientId;
      scope = claims.scope || scope;
      if (
        clientId.startsWith("mcp-client-v2-") &&
        body.client_secret &&
        !(await verifyClientSecret(env, clientId, body.client_secret))
      ) {
        return json(
          {
            error: "invalid_client",
            error_description: "Invalid client secret",
          },
          { status: 401, headers: noStore },
        );
      }
      const verifier = body.code_verifier || "";
      if (
        !claims.code_challenge ||
        claims.code_challenge_method !== "S256" ||
        !verifier ||
        !(await safelyEqual(await sha256(verifier), claims.code_challenge))
      ) {
        return json(
          {
            error: "invalid_grant",
            error_description: "PKCE verification failed",
          },
          { status: 400, headers: noStore },
        );
      }
    } catch (error) {
      return json(
        {
          error: "invalid_grant",
          error_description:
            error instanceof Error ? error.message : "Invalid authorization code",
        },
        { status: 400, headers: noStore },
      );
    }
  } else if (body.grant_type === "refresh_token") {
    if (!body.refresh_token) {
      return json(
        {
          error: "invalid_request",
          error_description: "Missing refresh_token",
        },
        { status: 400, headers: noStore },
      );
    }
    try {
      const claims = await verifySignedToken(env, body.refresh_token, "refresh");
      if (
        body.client_id &&
        claims.client_id &&
        body.client_id !== claims.client_id
      ) {
        throw new Error("Refresh token was issued to another client");
      }
      clientId = claims.client_id || clientId;
      scope = claims.scope || scope;
      if (
        clientId.startsWith("mcp-client-v2-") &&
        body.client_secret &&
        !(await verifyClientSecret(env, clientId, body.client_secret))
      ) {
        return json(
          {
            error: "invalid_client",
            error_description: "Invalid client secret",
          },
          { status: 401, headers: noStore },
        );
      }
    } catch (error) {
      return json(
        {
          error: "invalid_grant",
          error_description:
            error instanceof Error ? error.message : "Invalid refresh token",
        },
        { status: 400, headers: noStore },
      );
    }
  } else {
    return json(
      {
        error: "unsupported_grant_type",
        error_description: "Unsupported grant_type",
      },
      { status: 400, headers: noStore },
    );
  }

  const accessToken = await createSignedToken(
    env,
    { typ: "access", sub: clientId, client_id: clientId, scope },
    TOKEN_TTL_SECONDS,
  );
  const refreshToken = await createSignedToken(
    env,
    { typ: "refresh", sub: clientId, client_id: clientId, scope },
    TOKEN_TTL_SECONDS,
  );
  return json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    },
    { headers: noStore },
  );
}

function unauthorizedMcp(request: Request, detail: string, chatgpt = false): Response {
  const baseUrl = new URL(request.url).origin;
  return json(
    { error: "unauthorized", error_description: detail },
    {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"` +
          (chatgpt ? `, scope="${CHATGPT_SCOPES.join(" ")}"` : ""),
        ...(chatgpt ? { "cache-control": "no-store" } : {}),
      },
    },
  );
}

async function proxyMcp(request: Request, env: Env): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  const authorization = request.headers.get("authorization") ?? "";
  const issuer = env.CHATGPT_ISSUER;
  if (!authorization.toLowerCase().startsWith("bearer ")) {
    return unauthorizedMcp(request, "Missing Bearer token", Boolean(issuer));
  }
  let claims: TokenPayload;
  try {
    claims = await verifySignedToken(env, authorization.slice(7).trim(), "access");
    if (issuer && !hasChatGptClaims(claims, issuer)) throw new Error("Invalid token issuer, audience or scope");
  } catch (error) {
    return unauthorizedMcp(
      request,
      error instanceof Error ? error.message : "Invalid Bearer token",
      Boolean(issuer),
    );
  }
  if (!env.GITHUB_PAT) {
    return json(
      { error: "server_error", error_description: "GITHUB_PAT is not configured" },
      { status: 503, headers: CORS_HEADERS },
    );
  }

  if (issuer) {
    const body = request.method === "POST" ? await request.clone().arrayBuffer() : undefined;
    console.info("chatgpt-request", JSON.stringify(chatGptRequestFacts(request, body)));
    const result = await serveChatGptMcp(request, env, claims.sub ?? claims.client_id);
    console.info("chatgpt-response", JSON.stringify({ status: result.status }));
    return result;
  }

  const body = request.method === "GET" || request.method === "HEAD"
    ? undefined : await request.arrayBuffer();
  const rpc = request.method === "POST" && body
    ? parseRpc(body, request.headers.get("content-type")) : undefined;
  const local = await handleLocal(request, rpc, env, claims.sub ?? claims.client_id);
  if (local) return local;
  const listId = listRequest(rpc);
  const diagnostics = env.GEMINI_DIAGNOSTICS === "1";
  const enhanceToolList = listId === undefined ? undefined : (body: unknown) =>
    addTools(body, listId, Boolean(env.UPLOADS), diagnostics);
  if (diagnostics && rpc) {
    const method = ["initialize", "tools/list", "tools/call"].includes(rpc.method) ? rpc.method : "other";
    console.info("gemini-diagnostic", "mcp", method, listId !== undefined);
  }

  const upstreamUrl = env.UPSTREAM_MCP_URL || DEFAULT_UPSTREAM_MCP_URL;
  const upstreamHeaders = new Headers({ authorization: `Bearer ${env.GITHUB_PAT}` });
  const configuredTools = env.UPSTREAM_TOOLS?.trim();
  if (configuredTools) upstreamHeaders.set("x-mcp-tools", configuredTools);
  const configuredToolsets = env.UPSTREAM_TOOLSETS?.trim();
  if (configuredToolsets) upstreamHeaders.set("x-mcp-toolsets", configuredToolsets);
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders.set(name, value);
  }
  if (!upstreamHeaders.has("accept")) {
    upstreamHeaders.set("accept", "application/json, text/event-stream");
  }

  const upstream = await fetch(upstreamUrl, {
    method: request.method,
    headers: upstreamHeaders,
    body,
    redirect: "manual",
  });
  if (upstream.status === 401) {
    if (diagnostics) console.info("gemini-diagnostic", "upstream_authentication_failed", upstream.status);
    void upstream.body?.cancel().catch(() => {});
    return json(
      {
        error: "upstream_authentication_failed",
        error_description: "The GitHub MCP upstream rejected the Worker's credential. Check GITHUB_PAT in the Worker settings.",
      },
      { status: 502, headers: { ...CORS_HEADERS, "cache-control": "no-store" } },
    );
  }
  const headers = new Headers(CORS_HEADERS);
  for (const name of [
    "content-type",
    "mcp-session-id",
    "mcp-protocol-version",
    "cache-control",
  ]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (enhanceToolList) headers.set("cache-control", "no-store");

  const contentType = upstream.headers.get("content-type")?.toLowerCase() ?? "";
  let responseBody: BodyInit | null = upstream.body;
  if (upstream.body && contentType.includes("application/json")) {
    const text = await upstream.text();
    if (enhanceToolList && upstream.ok) {
      try {
        responseBody = JSON.stringify(normalizeGitHubMcpContent(enhanceToolList(JSON.parse(text))));
      } catch {
        responseBody = text;
      }
    } else {
      responseBody = normalizeGitHubMcpJson(text);
    }
  } else if (upstream.body && contentType.includes("text/event-stream")) {
    responseBody = normalizeSseStream(upstream.body, upstream.ok ? enhanceToolList : undefined);
  }

  return new Response(responseBody, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      const issuer = env.CHATGPT_ISSUER;
      if (issuer && (url.protocol !== "https:" || url.origin !== issuer)) {
        return json({ error: "not_found" }, { status: 404 });
      }
      if (url.pathname === "/" || url.pathname === "/health") {
        return json({
          status: (issuer ? !chatGptSetupError(env, true) : env.GITHUB_PAT && env.ADMIN_PIN && env.SIGNING_SECRET)
            ? "ok" : "error",
          service: "githubdevmcp-v2",
          version: VERSION,
          features: [
            "search-batch",
            "object-cache",
            "raw-blobs",
            "chained-edits",
            "transaction-copy",
            "inline-tree-blobs",
            "text-chunks",
            "github-stage-diagnostics",
            "explicit-bearer-cas",
            "reachability-required",
            "octokit-error-cause-restored",
            "v22-dry-run",
            "v22-context-lines",
            "v22-multi-range-read",
            "v22-multi-needle-search",
            "v22-list-only",
            "v3-code-outline",
            "v3-symbol-navigate",
            "v3-repo-map",
            "v3-structured-edit",
            "v3-tree-sitter-wasm",
            ...(env.UPLOADS ? ["v31-source-import", "v31-import-checkpoints", "v31-pinned-license"] : []),
          ],
          parser: treeSitterHealth(),
        });
      }
      if (
        url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp"
      ) {
        return withCors(protectedResourceResponse(request, env));
      }
      if (
        url.pathname === "/.well-known/oauth-authorization-server" ||
        url.pathname === "/.well-known/oauth-authorization-server/mcp" ||
        (!issuer && url.pathname === "/.well-known/openid-configuration")
      ) {
        return withCors(metadataResponse(request, env));
      }
      if (!issuer && url.pathname === "/register" && request.method === "POST") {
        return withCors(await registerClient(request, env));
      }
      if (url.pathname === "/authorize") {
        return issuer ? await authorizeChatGpt(request, env, issuer) : await authorizeRequest(request, env);
      }
      if (url.pathname === "/token" && request.method === "POST") {
        return withCors(issuer ? await chatGptTokenRequest(request, env, issuer) : await tokenRequest(request, env));
      }
      if (url.pathname === "/mcp" || (!issuer && url.pathname === "/mcp/")) {
        return withCors(await proxyMcp(request, env));
      }
      return json({ error: "not_found" }, { status: 404 });
    } catch (error) {
      return json(
        {
          error: "server_error",
          error_description:
            error instanceof Error ? error.message : "Unexpected error",
        },
        { status: 500 },
      );
    }
  },
};
