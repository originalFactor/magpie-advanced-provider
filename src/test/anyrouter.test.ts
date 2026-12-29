import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./runtime-fixture.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";

const cred = (username: string) => JSON.stringify({ username, secret: "fixture-\"secret" });
let stateDir: string;
test.beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "magpie-anyrouter-"));
});
test.afterEach(() => rm(stateDir, { recursive: true, force: true }));

const provider = { baseURL: "https://anyrouter.top/", protocol: "anthropic",
  key: { key: "model-key", cred: cred("alice"), balance_key: JSON.stringify({ key: "system-a", user_id: 42 }) },
  balance: "anyrouter", checkin: { type: "preset", preset: "anyrouter" } };
const options = (changes = {}) => ({ providers: { anyrouter: { stateDir, ...provider, ...changes } } });
const status = { turnstile_check: false, password_login_enabled: true, password_login_encryption_enabled: false,
  checkin_enabled: true, quota_per_unit: 200000 };
const ok = (data: unknown) => ({ success: true, data });
const login = (id = 42) => ok({ access_token: `panel-${id}`, user: { id } });
const state = (checked_in_today: unknown) => ok({ enabled: true, stats: { checked_in_today } });
const challenge = `<script>var arg1 = '0123456789ABCD3F0123456789abcdef01234567'; acw_sc__v2();</script>`;
const cookie = "acw_sc__v2=02c7186598ab1a508a4f6064e4fa746323ab17c6";

type PanelRequest = RequestInit & { headers: Headers; body?: string };

function panel(t: TestContext, respond: (path: string, init: PanelRequest) => unknown, home = () => challenge) {
  const calls: (PanelRequest & { url: URL })[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL | Request, init: PanelRequest) => {
    const url = input instanceof Request ? new URL(input.url) : input;
    const request = input instanceof Request
      ? { ...init, method: input.method, headers: input.headers, body: input.body ? await input.text() : undefined }
      : init;
    calls.push({ url, ...request });
    if (url.pathname === "/") {
      const headers = new Headers(request?.headers);
      const page = headers.get("cookie")?.includes("acw_sc__v2=") ? "<html><body>home</body></html>" : home();
      return new Response(page, { headers: { "content-type": "text/html" } });
    }
    const reply = await respond(url.pathname, request);
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return calls;
}

test("AnyRouter discovers models with only the inference key, including the site root URL", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url) === "https://pi.dev/api/models") return Response.json({});
    calls.push([String(url), Object.fromEntries(init.headers)]);
    return Response.json({ data: [{ id: "claude-example", type: "model" }] });
  });
  const hooks = await plugin({}, options());
  const models = await hooks.provider.models({});
  assert.deepEqual(Object.keys(models), ["claude-example"]);
  assert.equal(models["claude-example"].api.url, (await hooks.auth.loader()).baseURL);
  assert.deepEqual(calls, [["https://anyrouter.top/v1/models", { "anthropic-version": "2023-06-01", "x-api-key": "model-key" }]]);
});

test("AnyRouter registers and selects balance and check-in credentials independently", async (t) => {
  const calls = panel(t, () => assert.fail());
  const loginOnly = { key: "login-only", cred: cred("alice"), balance_key: " " };
  const tokenOnly = { key: "token-only", balance_key: "system-b" };
  const checkin = await plugin({}, options({ key: loginOnly }));
  assert.deepEqual(await checkin.auth.usage(), { windows: [] });
  const balance = await plugin({}, options({ key: tokenOnly }));
  assert.ok(!Object.hasOwn(balance.auth, "checkin"));
  const { auth } = await plugin({}, options({ key: [loginOnly, tokenOnly] }));
  assert.deepEqual(await auth.usage(), { windows: [] });
  assert.equal((await prepareRuntime(options({ key: [loginOnly, tokenOnly] })).checkin("anyrouter", "key-2")).outcome, "ineligible");
  assert.equal(calls.length, 0);
});

test("AnyRouter pairs each system token with a fresh cookie and only reads user/self", async (t) => {
  const pages = [challenge, `<script>var arg1 = "0123456789abcdef0123456789ABCDEF01234567"; acw_sc__v2();</script>`];
  const calls = panel(t, (_, { headers }) => ok({ quota: headers.get("authorization") === "system-a" ? "625000" : -250000 }), () => pages.shift());
  const config = options({ checkin: false, balanceUseWafer: true, headers: { cookie: "stale", "new-api-user": "99", "x-api-key": "model-key" },
    key: [provider.key, { keys: ["b", "c"], balance_key: "system-b" }] });
  const { auth } = await plugin({}, config);
  assert.equal(calls.length, 0);
  assert.ok(!Object.hasOwn(auth, "checkin"));
  const usages = await Promise.all([auth.usage(), auth.usage(async () => ({ key: "advanced-provider:anyrouter:key-2" }))]);
  assert.deepEqual(usages.map(({ windows }) => windows), [1.25, -0.5].map((balance) => [{ name: "余额", balance, aside: true }]));
  assert.deepEqual(usages.map(({ results }) => results?.[0]?.balance), [1.25, -0.5]);
  assert.deepEqual(calls.map(({ url }) => url.pathname).sort(), ["/", "/", "/", "/", "/api/user/self", "/api/user/self"]);
  for (const { url, headers, method, redirect, body } of calls) {
    assert.equal(url.origin, "https://anyrouter.top");
    assert.equal(redirect, "error");
    assert.equal(method ?? "GET", "GET");
    assert.equal(body, undefined);
    assert.equal(headers.get("x-api-key"), null);
  }
  const balances = calls.filter(({ url }) => url.pathname === "/api/user/self");
  assert.deepEqual(balances.map(({ headers }) => [headers.get("authorization"), headers.get("new-api-user"), headers.get("cookie")]), [
    ["system-a", "42", cookie],
    ["system-b", null, "acw_sc__v2=d2c7186598ab1a508a4f6064e4fa746323ab17c6"],
  ]);
  const homeReplays = calls.filter(({ url, headers }) => url.pathname === "/" && headers.get("cookie"));
  assert.equal(homeReplays.length, 2);
  assert.ok(homeReplays.some(({ headers }) => headers.get("cookie") === cookie));
  assert.ok(homeReplays.some(({ headers }) => headers.get("cookie") === "acw_sc__v2=d2c7186598ab1a508a4f6064e4fa746323ab17c6"));
  for (const { headers } of calls.filter(({ url }) => url.pathname === "/")) {
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(headers.get("new-api-user"), null);
  }
});

test("AnyRouter rejects a wallet for a different user", async (t) => {
  panel(t, () => ok({ id: 77, quota: 100000 }));
  const hooks = prepareRuntime(options());
  const result = await hooks.usage("anyrouter", "key-1");
  assert.deepEqual(result.windows, []);
  assert.match(result.error, /user_id/);
});

test("AnyRouter checks today before claiming once and converts the actual award", async (t) => {
  const calls = panel(t, (path, { method }) => path === "/api/status" ? ok(status) : path.endsWith("/login") ? login()
    : method === "GET" ? state(false) : ok({ quota_awarded: 250000 }));
  const hooks = prepareRuntime(options({ balance: false, headers: { cookie: "unrelated", authorization: "unrelated" } }));
  const [a, b] = await Promise.all([hooks.checkin("anyrouter", "key-1"), hooks.checkin("anyrouter", "key-1")]);
  assert.deepEqual(a, b);
  assert.equal(a.outcome, "claimed");
  assert.equal(a.credit, 1.25);
  assert.deepEqual(calls.map(({ method, url }) => [method, url.pathname]), [
    ["GET", "/"], ["GET", "/"], ["GET", "/api/status"], ["POST", "/api/user/login"], ["GET", "/api/user/checkin"],
    ["POST", "/api/user/checkin"], ["POST", "/api/user/auth/logout"],
  ]);
  assert.deepEqual(JSON.parse(calls[3].body), { username: "alice", password: "fixture-\"secret" });
  for (const [i, r] of calls.entries()) {
    assert.equal(r.redirect, "error");
    assert.equal(r.url.origin, "https://anyrouter.top");
    assert.equal(r.headers.get("cookie"), i === 0 ? null : cookie);
    assert.equal(r.headers.get("authorization"), i < 4 ? null : "Bearer panel-42");
  }
});

test("AnyRouter withholds account credentials and API keys when the homepage challenge is invalid", async (t) => {
  const calls = panel(t, () => assert.fail(), () => "<script>var arg1 = 'private';</script>");
  const hooks = prepareRuntime(options({ balanceUseWafer: true }));
  assert.equal((await hooks.checkin("anyrouter", "key-1")).outcome, "captcha");
  const result = await hooks.usage("anyrouter", "key-1");
  assert.deepEqual(result.windows, []);
  assert.doesNotMatch(result.error, /private|fixture/);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ["/", "/"]);
  for (const { headers, body } of calls) {
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-api-key"), null);
    assert.equal(body, undefined);
  }
});

test("AnyRouter stops before login on verification, disabled features or invalid units", async (t) => {
  let flags: Partial<typeof status>;
  const calls = panel(t, () => ok({ ...status, ...flags }));
  const hooks = prepareRuntime(options());
  for (const [changes, outcome] of [[{ turnstile_check: true }, "captcha"], [{ password_login_encryption_enabled: true }, "ineligible"],
    [{ password_login_enabled: false }, "ineligible"], [{ checkin_enabled: false }, "inactive"], [{ quota_per_unit: 0 }, "failed"]] as const) {
    flags = changes;
    assert.equal((await hooks.checkin("anyrouter", "key-1")).outcome, outcome);
  }
  assert.ok(calls.every((r) => ["/", "/api/status"].includes(r.url.pathname)));
});

test("AnyRouter never resubmits uncertain results or exposes response bodies", async (t) => {
  let auth: unknown, today: unknown;
  const calls = panel(t, (path, { method }) => {
    if (path === "/api/status") return ok(status);
    if (path.endsWith("/login")) return auth;
    if (method === "GET") return today;
    throw new Error("private");
  });
  const hooks = prepareRuntime(options());
  for (const [session, checkin, outcome, posts] of [
    [{ success: false, message: "private" }, null, "failed", 0], [ok({ challenge: "private" }), null, "ineligible", 0],
    [login(), state(true), "done", 0], [login(), state("false"), "failed", 0], [login(), state(false), "failed", 1],
  ]) {
    auth = session; today = checkin; calls.length = 0;
    const result = await hooks.checkin("anyrouter", "key-1");
    assert.equal(result.outcome, outcome);
    assert.doesNotMatch(JSON.stringify(result), /private|fixture|panel-42/);
    assert.equal(calls.filter((r) => r.url.pathname === "/api/user/checkin" && r.method === "POST").length, posts);
  }
});

test("AnyRouter never falls back to login or model billing on additional verification", async (t) => {
  const calls = panel(t, () => new Response("private", { headers: { "content-type": "text/html; charset=utf-8" } }));
  const hooks = prepareRuntime(options());
  assert.equal((await hooks.checkin("anyrouter", "key-1")).outcome, "captcha");
  const unavailable = await hooks.usage("anyrouter", "key-1");
  assert.deepEqual(unavailable.windows, []);
  assert.match(unavailable.error, /JSON 解析失败/);
  assert.equal(unavailable.results?.[0].error?.responseContent, "private");
  assert.doesNotMatch(JSON.stringify(unavailable), /fixture|system-a|model-key/);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ["/", "/", "/api/status", "/api/user/self"]);
});

test("AnyRouter pools only query distinct explicit system credentials", async (t) => {
  const calls = panel(t, (_, { headers }) => headers.get("authorization") === "system-a" ? ok({ quota: 500000 })
    : Response.json({ message: "无权进行此操作，未提供 New-Api-User" }, { status: 401 }));
  const hooks = prepareRuntime(options({ key: { keys: [provider.key, { key: "duplicate", balance_key: provider.key.balance_key },
    "no-token", { key: "other", balance_key: "system-b" }] } }));
  const usage = await hooks.usage("anyrouter", "key-1");
  assert.deepEqual(usage.windows, [{ name: "余额（部分）", balance: 1, aside: true }]);
  assert.equal(usage.error, "余额查询部分成功（1/2）");
  assert.equal(usage.results?.[0].balance, 1);
  assert.match(usage.results?.[1].error?.message, /user_id/);
  assert.deepEqual(calls.filter(({ url }) => url.pathname !== "/").map(({ headers }) => headers.get("authorization")).sort(), ["system-a", "system-b"]);
});

test("AnyRouter cancels pending HTTP requests at the configured deadline", async (t) => {
  const calls = panel(t, (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const hooks = prepareRuntime(options({ checkin: { ...provider.checkin, timeoutMs: 100 } }));
  const result = await hooks.checkin("anyrouter", "key-1");
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /超时/);
  assert.equal(calls.map(({ url }) => url.pathname).join(","), "/,/,/api/status");
  assert.ok(calls.every(({ signal }) => signal.aborted));
});
