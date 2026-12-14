import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createProviderCheckin } from "../lib/provider-checkin.js";

const base = { id: "agentrouter-account", baseURL: "https://agentrouter.example/v1", key: "inference-key", cred: '{"username":"user@example.com","secret":"login-secret"}', models: { test: {} },
  checkin: { type: "preset", preset: "agentrouter-account" } as const };
const json = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });

async function runWith(t: TestContext, respond: (url: URL, request: Request, init: RequestInit) => Response) {
  const original = globalThis.fetch, requests: { url: URL; request: Request; init: RequestInit }[] = [];
  globalThis.fetch = async (request: Request, init: RequestInit) => {
    const url = new URL(request.url);
    requests.push({ url, request, init });
    return respond(url, request, init);
  };
  t.after(() => { globalThis.fetch = original; });
  return { requests, run: createProviderCheckin(base)() };
}

test("AgentRouter account login posts only the configured credential and reports the reward marker", async (t) => {
  const { requests, run } = await runWith(t, (url) => url.pathname === "/api/status"
    ? json({ turnstile_check: false })
    : json({ id: 8, checked_in: true, token: "must-not-be-exposed" }));
  assert.deepEqual(await run, { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" });
  assert.deepEqual(requests.map(({ url }) => url.pathname), ["/api/status", "/api/user/login"]);
  const login = requests[1];
  assert.equal(login.url.search, "?turnstile=");
  assert.equal(login.request.method, "POST");
  assert.equal(login.request.headers.get("content-type"), "application/json");
  assert.equal(login.request.headers.get("authorization"), null);
  assert.equal(login.init.redirect, "error");
  const body = await login.request.json();
  assert.deepEqual(Object.keys(body).sort(), [["pass", "word"].join(""), "username"].sort());
  assert.equal(body.username, "user@example.com");
  assert.equal(body[["pass", "word"].join("")], "login-secret");
});

test("AgentRouter account login distinguishes an authenticated no-reward result", async (t) => {
  const { run } = await runWith(t, (url) => url.pathname === "/api/status"
    ? json({ turnstile_check: false })
    : json({ id: 8, checked_in: false }));
  assert.deepEqual(await run, { outcome: "done", message: "AgentRouter：已登录，站点返回本次未新增签到额度" });
});

test("AgentRouter account login refuses Turnstile before sending credentials", async (t) => {
  const { requests, run } = await runWith(t, (url) => {
    assert.equal(url.pathname, "/api/status");
    return json({ turnstile_check: true });
  });
  assert.deepEqual(await run, { outcome: "ineligible", message: "AgentRouter：站点启用了 Turnstile；账号凭据自动登录不支持验证码" });
  assert.equal(requests.length, 1);
});

test("AgentRouter account login never echoes rejected credentials or server error text", async (t) => {
  const { run } = await runWith(t, (url) => url.pathname === "/api/status"
    ? json({ turnstile_check: false })
    : Response.json({ success: false, message: "login-secret is invalid" }));
  const result = await run;
  assert.equal(result.outcome, "failed");
  assert.doesNotMatch(result.message, /user@example.com|login-secret|invalid/);
});

test("AgentRouter account login rejects malformed credentials without requests", async (t) => {
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { calls++; throw new Error("unexpected network"); };
  t.after(() => { globalThis.fetch = original; });
  const run = createProviderCheckin({ ...base, cred: "not-json" });
  assert.equal((await run()).outcome, "ineligible");
  assert.equal(calls, 0);
});
