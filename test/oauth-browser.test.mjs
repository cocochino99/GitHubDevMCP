import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { chromium } from "playwright-core";

function workerModules() {
  const wasm = readdirSync(".wrangler/build").filter((file) => file.endsWith(".wasm"))
    .map((file) => ({ type: "CompiledWasm", path: `.wrangler/build/${file}` }));
  return [{ type: "ESModule", path: ".wrangler/build/index.js" }, ...wasm];
}

test("Chromium submits authorization under self-only CSP and follows the Google callback", { timeout: 30_000 }, async () => {
  const pin = "123456789012";
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: workerModules(), compatibilityDate: "2026-11-22",
    bindings: { GITHUB_PAT: "fixture-pat", ADMIN_PIN: pin, SIGNING_SECRET: "fixture-signing-secret" },
  }));
  let browser;
  try {
    const origin = await runtime.ready;
    const callback = new URL("https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-browser?from=test");
    const registration = await fetch(new URL("/register", origin), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Chromium fixture", redirect_uris: [callback.href] }),
    });
    assert.equal(registration.status, 201);
    const { client_id, client_secret } = await registration.json();
    const code_verifier = "browser-test-verifier-with-more-than-forty-three-characters";
    const code_challenge = createHash("sha256").update(code_verifier).digest("base64url");
    const state = 'browser&state="<ok>"';
    const authorize = new URL("/authorize", origin);
    authorize.search = new URLSearchParams({
      client_id, redirect_uri: callback.href, state, response_type: "code",
      code_challenge, code_challenge_method: "S256",
    }).toString();

    browser = await chromium.launch();
    const page = await browser.newPage({ locale: "en-US" });
    const isCallback = (url) => url.origin === callback.origin && url.pathname === callback.pathname;
    // Intercept the recipient, not the form POST or its navigation. The browser
    // still enforces CSP and must issue a real top-level HTTPS callback request.
    await page.route(isCallback, (route) => route.fulfill({ status: 200, contentType: "text/html",
      body: "<h1>Google callback fixture</h1>" }));

    const form = await page.goto(authorize.href);
    assert.equal(form.status(), 200);
    assert.match(form.headers()["content-security-policy"], /form-action 'self'/);
    await page.getByLabel("Authorization PIN").fill(pin);

    const posted = page.waitForResponse((response) =>
      new URL(response.url()).pathname === "/authorize" && response.request().method() === "POST");
    const arrived = page.waitForRequest((request) => isCallback(new URL(request.url())));
    const [post, request] = await Promise.all([
      posted, arrived, page.getByRole("button", { name: "Authorize and continue", exact: true }).click(),
    ]);
    assert.equal(post.status(), 200);
    assert.match(post.headers()["content-security-policy"], /form-action 'self'/);
    assert.equal(post.headers()["cache-control"], "no-store");
    assert.equal(post.headers()["location"], undefined);
    assert.equal(request.method(), "GET");
    assert.equal(request.isNavigationRequest(), true);
    assert.equal(request.headers().referer, undefined);
    await page.getByRole("heading", { name: "Google callback fixture" }).waitFor();

    const received = new URL(request.url());
    assert.equal(received.searchParams.get("state"), state);
    assert.equal(received.searchParams.get("from"), "test");
    const code = received.searchParams.get("code");
    assert.ok(code);
    const exchange = await fetch(new URL("/token", origin), {
      method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", code, client_id, client_secret, code_verifier, redirect_uri: callback.href,
      }),
    });
    assert.equal(exchange.status, 200);
    assert.equal((await exchange.json()).token_type, "Bearer");
  } finally {
    await browser?.close();
    await runtime.dispose();
  }
});
