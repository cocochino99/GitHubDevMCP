export class ToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function githubStatus(error: unknown): number | undefined {
  const original = unwrapGitHubError(error);
  if (original && typeof original === "object" && "status" in original && typeof original.status === "number") {
    return original.status;
  }
  return undefined;
}

/** Only allowlisted GitHub response fields; never serialize Octokit request/options. */
export type GitHubFailure = Record<string, unknown>;
export class GitHubRequestError extends Error {
  constructor(readonly status: number, readonly details: GitHubFailure, readonly errors?: unknown[]) {
    super("GitHub API rejected the request.");
  }
}

/** @octokit/request 10.0.19 wraps custom-fetch exceptions as RequestError(500)
 * with the original exception in cause. Recover only our own trusted error
 * classes, never arbitrary nested HTTP status, request options or credentials. */
export function unwrapGitHubError(error: unknown): unknown {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8; depth++) {
    if (current instanceof GitHubRequestError || current instanceof ToolError) return current;
    if (!(current instanceof Error) || seen.has(current)) break;
    seen.add(current);
    current = current.cause;
  }
  return error;
}

export function githubDiagnostics(error: unknown): GitHubFailure {
  const original = unwrapGitHubError(error);
  return original instanceof GitHubRequestError ? original.details : {};
}

export function credentialKind(token: string): string {
  if (token.startsWith("github_pat_")) return "fine_grained_pat";
  if (token.startsWith("ghp_")) return "classic_pat";
  if (token.startsWith("ghs_")) return "installation_token";
  if (token.startsWith("ghu_")) return "app_user_token";
  if (token.startsWith("gho_")) return "oauth_token";
  return "unknown";
}

export function safeGitHubText(value: unknown, token: string): string | undefined {
  if (typeof value !== "string") return undefined;
  return (token ? value.split(token).join("[redacted]") : value)
    .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/gi, "[redacted]")
    .replace(/(?:Bearer|token)\s+[A-Za-z0-9_.-]{12,}/gi, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 500);
}

export async function githubFailure(response: Response, method: string, path: string,
  stage: string, token: string, payload?: unknown): Promise<GitHubRequestError> {
  const details: GitHubFailure = {
    github_status: response.status, github_method: method, github_path: path,
    github_stage: stage, github_auth_type: credentialKind(token),
  };
  const headers: Record<string, string> = {};
  for (const name of ["x-github-request-id", "x-accepted-github-permissions", "x-oauth-scopes",
    "x-accepted-oauth-scopes", "x-ratelimit-limit", "x-ratelimit-remaining",
    "x-ratelimit-reset", "x-ratelimit-resource", "retry-after"]) {
    const value = safeGitHubText(response.headers.get(name), token);
    if (value) headers[name] = value;
  }
  details.github_headers = headers;
  if (payload === undefined) {
    try { payload = await response.json(); } catch { /* Non-JSON upstream error. */ }
  }
  const body = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  const message = safeGitHubText(body.message, token);
  if (message) details.github_message = message;
  const errors = Array.isArray(body.errors) ? body.errors.slice(0, 8).map((entry: unknown) => {
    const e = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    return { message: safeGitHubText(e.message, token), type: safeGitHubText(e.type, token),
      code: safeGitHubText(e.code, token) };
  }) : undefined;
  if (errors?.length) details.github_errors = errors;
  const combined = [message, ...((errors ?? []).map((e) => e.message))].join(" ");
  details.github_failure_kind = response.status === 429 || headers["x-ratelimit-remaining"] === "0" ||
    headers["retry-after"] || /rate limit|abuse detection/i.test(combined) ? "rate_limit" :
    response.status === 401 ? "authentication" :
    /protected branch|repository rule|GH006|GH013/i.test(combined) ? "branch_rule" :
    response.status === 403 || /forbidden|not accessible|permission/i.test(combined) ? "permission_or_policy" :
    response.status === 404 ? "not_found_or_access_hidden" : "other";
  return new GitHubRequestError(response.status, details, errors);
}
