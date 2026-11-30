import { DurableObject } from "cloudflare:workers";

// OpenAI's published stable Client ID Metadata Document. Only this exact
// client and callback are permitted by the personal ChatGPT deployment.
export const CHATGPT_CLIENT = "https://chatgpt.com/oauth/client.json";
export const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
export const CHATGPT_SCOPE = "github:access";
export const OFFLINE_SCOPE = "offline_access";
export const CHATGPT_SCOPES = [CHATGPT_SCOPE, OFFLINE_SCOPE];
export const CHATGPT_ACCESS_TTL = 60 * 60;
export const CHATGPT_REFRESH_TTL = 30 * 24 * 60 * 60;
export const CHATGPT_CODE_TTL = 5 * 60;

export function normalizeChatGptPin(value: string): string {
  return value.normalize("NFKC").replace(/[\s-]/g, "");
}

export function chatGptScope(requested: string | null): string | undefined {
  if (!requested) return CHATGPT_SCOPES.join(" ");
  const scopes = new Set(requested.trim().split(/\s+/));
  if (!scopes.has(CHATGPT_SCOPE) || [...scopes].some((scope) => !CHATGPT_SCOPES.includes(scope))) return;
  return CHATGPT_SCOPES.filter((scope) => scopes.has(scope)).join(" ");
}

export async function validateChatGptClient(): Promise<boolean> {
  try {
    const response = await fetch(CHATGPT_CLIENT, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) return false;
    const metadata = await response.json<{
      client_id?: unknown;
      client_name?: unknown;
      redirect_uris?: unknown;
      token_endpoint_auth_methods_supported?: unknown;
      token_endpoint_auth_method?: unknown;
    }>();
    const methods = metadata.token_endpoint_auth_methods_supported ?? [metadata.token_endpoint_auth_method];
    return metadata.client_id === CHATGPT_CLIENT &&
      typeof metadata.client_name === "string" && metadata.client_name.length > 0 &&
      Array.isArray(metadata.redirect_uris) && metadata.redirect_uris.includes(CHATGPT_REDIRECT) &&
      Array.isArray(methods) && methods.includes("none");
  } catch {
    return false;
  }
}

/** A per-code object serializes redemption and erases the marker after expiry. */
export class ChatGptAuthorizationCode extends DurableObject {
  async redeem(expiresAt: number): Promise<boolean> {
    return this.ctx.storage.transaction(async (transaction) => {
      if (Date.now() >= expiresAt || await transaction.get("redeemed")) return false;
      await transaction.put("redeemed", true);
      await transaction.setAlarm(expiresAt);
      return true;
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
