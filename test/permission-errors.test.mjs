import assert from "node:assert/strict";
import test from "node:test";
import { ToolError, githubStatus, githubDiagnostics, githubFailure, unwrapGitHubError } from "../src/v2/errors.ts";

const token = "github_pat_TEST_ONLY_01234567890";
const makeFailure = (status, body, headers = {}) => githubFailure(
  Response.json(body, { status, headers }), "POST", "/repos/fixture/repo/git/trees", "create_tree", token);
const wrap = (cause) => Object.assign(new Error("Octokit transport error", { cause }), { status: 500 });

test("REST 403 survives the pinned Octokit RequestError cause wrapper and is redacted", async () => {
  const error = await makeFailure(403, { message: "Resource not accessible by " + token }, {
    "x-github-request-id": "fixture-403", "x-accepted-github-permissions": "contents=write",
    "x-ratelimit-remaining": "42", "authorization": "Bearer " + token });
  const wrapped = wrap(error);
  assert.equal(unwrapGitHubError(wrapped), error);
  assert.equal(githubStatus(wrapped), 403);
  const data = githubDiagnostics(wrapped);
  assert.equal(data.github_stage, "create_tree");
  assert.equal(data.github_auth_type, "fine_grained_pat");
  assert.equal(data.github_failure_kind, "permission_or_policy");
  assert.equal(data.github_headers["x-github-request-id"], "fixture-403");
  assert.equal(data.github_headers["x-accepted-github-permissions"], "contents=write");
  assert.ok(!("authorization" in data.github_headers));
  assert.ok(!JSON.stringify(data).includes(token));
});
test("local request budget and redirect errors survive nested wrappers", () => {
  for (const code of ["request_limit", "github_redirect"]) {
    const original = new ToolError(code, "local error");
    assert.equal(unwrapGitHubError(wrap(wrap(original))), original);
    assert.equal(githubStatus(wrap(original)), undefined);
  }
});
test("unknown external causes and cyclic errors are not promoted", () => {
  const unknown = wrap(Object.assign(new Error("external"), { status: 403 }));
  assert.equal(unwrapGitHubError(unknown), unknown);
  assert.equal(githubStatus(unknown), 500);
  assert.deepEqual(githubDiagnostics(unknown), {});
  const cycle = new Error("cycle");
  cycle.cause = cycle;
  assert.equal(unwrapGitHubError(cycle), cycle);
});
test("rate limit and branch policy are distinguished", async () => {
  assert.equal(githubDiagnostics(await makeFailure(403, { message: "secondary rate limit" },
    { "retry-after": "30" })).github_failure_kind, "rate_limit");
  assert.equal(githubDiagnostics(await makeFailure(403, { message: "GH013: repository rule violations" })).github_failure_kind, "branch_rule");
});
test("HTTP 200 GraphQL FORBIDDEN carries explicit errors", async () => {
  const response = Response.json({ errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] });
  const failure = await githubFailure(response, "POST", "/graphql", "publish_update_refs", token);
  const data = githubDiagnostics(failure);
  assert.equal(githubStatus(failure), 200);
  assert.equal(data.github_stage, "publish_update_refs");
  assert.equal(data.github_errors[0].type, "FORBIDDEN");
  assert.equal(data.github_failure_kind, "permission_or_policy");
});
test("authentication and hidden repository access are distinguished", async () => {
  assert.equal(githubDiagnostics(await makeFailure(401, { message: "Bad credentials" })).github_failure_kind, "authentication");
  assert.equal(githubDiagnostics(await makeFailure(404, { message: "Not Found" })).github_failure_kind, "not_found_or_access_hidden");
});
