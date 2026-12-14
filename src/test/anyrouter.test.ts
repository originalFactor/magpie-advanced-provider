import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import plugin from "../autocompact.provider.js";

const cred = (username: string) => JSON.stringify({ username, secret: "fixture-\"secret" });
const provider = { baseURL: "https://anyrouter.top/", protocol: "anthropic", key: { key: "model-key", cred: cred("alice") },
  balance: "anyrouter", checkin: { type: "preset", preset: "anyrouter" } };
const options = (changes = {}) => ({ providers: { anyrouter: { ...provider, ...changes } } });
const status = { turnstile_check: false, password_login_enabled: true, password_login_encryption_enabled: false,
  checkin_enabled: true, quota_per_unit: 200000 };
const ok = (data: unknown) => ({ success: true, data });
const login = (id = 42) => ok({ access_token: `panel-${id}`, user: { id } });
const state = (checked_in_today: unknown) => ok({ enabled: true, stats: { checked_in_today } });
const challenge = `<script>var arg1 = '0123456789ABCD3F0123456789abcdef01234567';</script>`;
const cookie = "acw_sc__v2=02c7186598ab1a508a4f6064e4fa746323ab17c6";

type PanelRequest = RequestInit & { headers: Headers; body?: string };

function panel(t: TestContext, respond: (path: string, init: PanelRequest) => unknown, home = () => challenge) {
  const calls: (PanelRequest & { url: URL })[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: PanelRequest) => {
    calls.push({ url, ...init });
    if (url.pathname === "/") return new Response(home(), { headers: { "content-type": "text/html" } });
    const reply = await respond(url.pathname, init);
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
  assert.equal(models["claude-example"].api.url, "https://anyrouter.top/v1");
  assert.deepEqual(calls, [["https://anyrouter.top/v1/models", { "anthropic-version": "2023-06-01", "x-api-key": "model-key" }]]);
});

test("AnyRouter registers hooks for the provider but skips accounts without login credentials", async (t) => {
  const calls = panel(t, () => assert.fail());
  const bare = { key: "other", balance_key: "unused" };
  const empty = await plugin({}, options({ key: bare }));
  assert.equal(empty.auth.usage, undefined);
  assert.equal(empty.auth.checkin, undefined);
  const { auth } = await plugin({}, options({ key: [bare, provider.key] }));
  const getAuth = async () => ({ key: bare.key });
  assert.deepEqual(await auth.usage(getAuth), { windows: [] });
  assert.equal((await auth.checkin(getAuth)).outcome, "ineligible");
  assert.equal(calls.length, 0);
});

test("AnyRouter reads one wallet per account, without check-in or sharing authentication", async (t) => {
  const pages = [challenge, `arg1: "0123456789abcdef0123456789ABCDEF01234567"`];
  const calls = panel(t, (path, { body, headers }) => {
    if (path === "/api/status") return ok(status);
    if (path === "/api/user/login") return login(JSON.parse(body).username === "alice" ? 1 : 2);
    const id = Number(headers.get("new-api-user"));
    if (path === "/api/user/self" && headers.get("authorization") === `Bearer panel-${id}`)
      return ok({ id, quota: id === 1 ? 0 : -100000 });
    return ok({});
  }, () => pages.shift());
  const config = options({ checkin: false, key: [provider.key, { keys: ["b", "c"], cred: cred("bob") }] });
  const { auth } = await plugin({}, config);
  assert.equal(calls.length, 0);
  assert.equal(auth.checkin, undefined);
  assert.deepEqual(await Promise.all([auth.usage(), auth.usage(async () => ({ key: "b" }))]),
    [0, -0.5].map((balance) => ({ windows: [{ name: "余额", balance, aside: true }] })));
  const wallets = calls.filter((r) => r.url.pathname === "/api/user/self");
  assert.deepEqual(Object.fromEntries(wallets.map(({ headers }) => [headers.get("new-api-user"), headers.get("cookie")])),
    { 1: cookie, 2: "acw_sc__v2=d2c7186598ab1a508a4f6064e4fa746323ab17c6" });
  assert.equal(calls.filter((r) => r.url.pathname === "/api/user/auth/logout").length, 2);
  assert.equal(calls.some((r) => r.url.pathname === "/api/user/checkin"), false);
});

test("AnyRouter rejects a wallet for a different user", async (t) => {
  panel(t, (path) => path === "/api/status" ? ok(status) : path.endsWith("/login") ? login() : ok({ id: 77, quota: 100000 }));
  const hooks = await plugin({}, options());
  const result = await hooks.auth.usage();
  assert.deepEqual(result.windows, []);
  assert.match(result.error, /未能确认账号额度/);
});

test("AnyRouter checks today before claiming once and converts the actual award", async (t) => {
  const calls = panel(t, (path, { method }) => path === "/api/status" ? ok(status) : path.endsWith("/login") ? login()
    : method === "GET" ? state(false) : ok({ quota_awarded: 250000 }));
  const hooks = await plugin({}, options({ balance: false, headers: { cookie: "unrelated", authorization: "unrelated" } }));
  const [a, b] = await Promise.all([hooks.auth.checkin(), hooks.auth.checkin()]);
  assert.deepEqual(a, b);
  assert.equal(a.outcome, "claimed");
  assert.equal(a.credit, 1.25);
  assert.deepEqual(calls.map(({ method, url }) => [method, url.pathname]), [
    ["GET", "/"], ["GET", "/api/status"], ["POST", "/api/user/login"], ["GET", "/api/user/checkin"],
    ["POST", "/api/user/checkin"], ["POST", "/api/user/auth/logout"],
  ]);
  assert.deepEqual(JSON.parse(calls[2].body), { username: "alice", password: "fixture-\"secret" });
  for (const [i, r] of calls.entries()) {
    assert.equal(r.redirect, "error");
    assert.equal(r.url.origin, "https://anyrouter.top");
    assert.equal(r.headers.get("cookie"), i === 0 ? null : cookie);
    assert.equal(r.headers.get("authorization"), i < 3 ? null : "Bearer panel-42");
  }
});

test("AnyRouter withholds account credentials and API keys when the homepage challenge is invalid", async (t) => {
  const calls = panel(t, () => assert.fail(), () => "<script>var arg1 = 'private';</script>");
  const hooks = await plugin({}, options());
  assert.equal((await hooks.auth.checkin()).outcome, "captcha");
  const result = await hooks.auth.usage();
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
  const hooks = await plugin({}, options());
  for (const [changes, outcome] of [[{ turnstile_check: true }, "captcha"], [{ password_login_encryption_enabled: true }, "ineligible"],
    [{ password_login_enabled: false }, "ineligible"], [{ checkin_enabled: false }, "inactive"], [{ quota_per_unit: 0 }, "failed"]] as const) {
    flags = changes;
    assert.equal((await hooks.auth.checkin()).outcome, outcome);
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
  const hooks = await plugin({}, options());
  for (const [session, checkin, outcome, posts] of [
    [{ success: false, message: "private" }, null, "failed", 0], [ok({ challenge: "private" }), null, "ineligible", 0],
    [login(), state(true), "done", 0], [login(), state("false"), "failed", 0], [login(), state(false), "failed", 1],
  ]) {
    auth = session; today = checkin; calls.length = 0;
    const result = await hooks.auth.checkin();
    assert.equal(result.outcome, outcome);
    assert.doesNotMatch(JSON.stringify(result), /private|fixture|panel-42/);
    assert.equal(calls.filter((r) => r.url.pathname === "/api/user/checkin" && r.method === "POST").length, posts);
  }
});

test("AnyRouter distinguishes limited billing quota from account balance when the panel requires verification", async (t) => {
  let limit = 8;
  const calls = panel(t, (path) => {
    if (path === "/api/status") return new Response("private", { headers: { "content-type": "text/html; charset=utf-8" } });
    return path.endsWith("subscription") ? { hard_limit_usd: limit } : { total_usage: 125 };
  });
  const hooks = await plugin({}, options());
  assert.equal((await hooks.auth.checkin()).outcome, "captcha");
  assert.equal(calls.length, 2);
  assert.deepEqual(await hooks.auth.usage(), { windows: [{ name: "密钥额度", balance: 6.75, aside: true }] });
  limit = 100000000;
  const unavailable = await hooks.auth.usage();
  assert.deepEqual(unavailable.windows, []);
  assert.doesNotMatch(unavailable.error, /private|fixture/);
  for (const { url, headers, body } of calls) {
    assert.equal(body, undefined);
    assert.equal(headers.get("cookie"), url.pathname === "/" ? null : cookie);
    assert.equal(headers.get("authorization"), url.pathname.startsWith("/v1/dashboard/billing/") ? "Bearer model-key" : null);
  }
});

test("AnyRouter cancels pending HTTP requests at the configured deadline", async (t) => {
  const calls = panel(t, (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  const hooks = await plugin({}, options({ checkin: { ...provider.checkin, timeoutMs: 100 } }));
  const result = await hooks.auth.checkin();
  assert.equal(result.outcome, "failed");
  assert.match(result.message, /超时/);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].signal, calls[1].signal);
  assert.equal(calls[1].signal.aborted, true);
});
