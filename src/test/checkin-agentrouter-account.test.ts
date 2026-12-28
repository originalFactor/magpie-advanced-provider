import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createProviderCheckin } from "../lib/provider-checkin.ts";

const base = { id: "agentrouter-account", baseURL: "https://agentrouter.example/v1", key: "inference-key", cred: '{"username":"user@example.com","secret":"login-secret"}', models: { test: {} },
  headers: { "user-agent": "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal", "x-global": "global" },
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
  assert.notEqual(login.request.headers.get("user-agent"), "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal");
  assert.equal(login.request.headers.get("x-global"), null);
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

test("AgentRouter account login completes the legacy WAF challenge without the configured user agent", async (t) => {
  const challenge = "<script>var arg1 = '0123456789ABCD3F0123456789abcdef01234567'; acw_sc__v2();</script>";
  const cookie = "acw_sc__v2=02c7186598ab1a508a4f6064e4fa746323ab17c6";
  const { requests, run } = await runWith(t, (url, request) => {
    if (url.pathname === "/api/status") {
      if (request.headers.get("cookie") !== cookie) {
        return new Response(challenge, { headers: { "content-type": "text/html" } });
      }
      return json({ turnstile_check: false });
    }
    return json({ id: 8, checked_in: true });
  });
  assert.deepEqual(await run, { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" });
  assert.deepEqual(requests.map(({ url }) => url.pathname), ["/api/status", "/api/status", "/api/user/login"]);
  assert.equal(requests[1].request.headers.get("cookie"), cookie);
  assert.notEqual(requests[1].request.headers.get("user-agent"), "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal");
});
