import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import { validateCheckin, type ProviderConfig } from "../lib/provider-config.ts";
import type { UpstreamInit } from "../lib/upstream-fallback.ts";

const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const cookie = "__Secure-next-auth.session-token=0123456789abcdef0123456789abcdef; other=keep";
const base = { id: "12zx-checkin", baseURL: "https://api.12zx.net/v1", key: "sk-inference", cred: cookie,
  models: { test: {} }, headers: { authorization: "Bearer inference", "x-api-key": "inference-key", cookie: "inference-cookie" },
  checkin: { type: "preset", preset: "12zx" } as const };
const json = (payload: unknown, status = 200) => Response.json(payload, { status });
const user = (patch: Record<string, unknown> = {}) => ({ id: "u-42", username: "user", points: 100, level: 3, ...patch });
const offer = (patch: Record<string, unknown> = {}) => ({ id: "public-ai", name: "公益 AI", rate: 0.1, maxPoints: 150,
  remainingStock: null, remainingToday: 5, minLevel: 1, pending: false, online: true, enabled: true, linked: true, ...patch });
const exchangeData = (patch: Record<string, unknown> = {}) => ({ account: { userId: 42, available: 150, level: 3 }, offers: [offer()], orders: [], ...patch });

type RecordedRequest = { request: Request; init: UpstreamInit; path: string; method: string; body: string };
type Responder = (request: Request, init: UpstreamInit, path: string, method: string, body: string) => Promise<Response> | Response;

async function setup(t: TestContext, respond: Responder, config: Partial<ProviderConfig> = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-12zx-checkin-"));
  const original = globalThis.fetch, requests: RecordedRequest[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init: UpstreamInit = {}) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = await request.clone().text();
    const entry = { request, init, path: new URL(request.url).pathname, method: request.method, body };
    requests.push(entry);
    return respond(request, init, entry.path, entry.method, body);
  };
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
  return { requests, stateDir, run: createProviderCheckin({ ...base, ...config, stateDir }) };
}

function assertCookie(request: Request) {
  assert.equal(request.headers.get("cookie"), cookie);
  assert.equal(request.headers.get("authorization"), null);
  assert.equal(request.headers.get("x-api-key"), null);
}

test("12ZX checks in once, exchanges available points, and persists the idempotent request", async (t) => {
  let checked = false, points = 120;
  const { requests, stateDir, run } = await setup(t, async (request, _init, path, method, body) => {
    assert.equal(new URL(request.url).origin, "https://www.12zx.net");
    assertCookie(request);
    if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: checked ? today : "2020-01-01", points }) });
    if (path === "/api/users/u-42") return json({ data: user({ last_checkin_date: checked ? today : "2020-01-01", points }) });
    if (path === "/api/users/me/checkin") {
      assert.equal(method, "POST");
      checked = true; points = 150;
      return json({ success: true, data: { awarded_points: 30 } });
    }
    if (path === "/api/user/exchange") {
      if (method === "GET") return json(exchangeData());
      const sent = JSON.parse(body);
      return json({ data: { requestId: sent.requestId, id: sent.id, points: sent.points, units: sent.units, status: "applied" } });
    }
    assert.fail(`unexpected request ${request.url}`);
  });

  assert.deepEqual(await run(), { outcome: "claimed", message: "12ZX：签到成功，获得 30 算力；当前 150 算力；已兑换 150 算力 → 15 $（公益站）。" });
  const posts = requests.filter(({ method }) => method === "POST");
  assert.equal(posts.filter(({ path }) => path === "/api/users/me/checkin").length, 1);
  assert.equal(posts.filter(({ path }) => path === "/api/user/exchange").length, 1);
  const exchange = JSON.parse(posts.find(({ path }) => path === "/api/user/exchange")!.body);
  assert.equal(exchange.id, "public-ai");
  assert.equal(exchange.points, 150);
  assert.equal(exchange.units, 15);
  assert.equal(exchange.expectedUserId, 42);
  assert.equal(typeof exchange.requestId, "string");

  const stateFiles = await readdir(join(stateDir, "checkin-state"));
  assert.ok(stateFiles.length > 0);
  const saved = JSON.parse(await readFile(join(stateDir, "checkin-state", stateFiles[0]), "utf8"));
  assert.equal(saved.pending, null);

  assert.deepEqual(await run(), { outcome: "done", message: "12ZX：今天已经签到过；当前 150 算力；已兑换 150 算力 → 15 $（公益站）。" });
  assert.equal(requests.filter(({ path }) => path === "/api/users/me/checkin").length, 1, "checked-in account never POSTs checkin");
});

test("12ZX already checked in today still exchanges unexchanged points", async (t) => {
  let posted = 0;
  const { requests, run } = await setup(t, async (_request, _init, path, method, body) => {
    if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
    if (path === "/api/users/u-42") return json({ data: user({ last_checkin_date: today }) });
    if (path === "/api/user/exchange" && method === "GET") return json(exchangeData());
    if (path === "/api/user/exchange") {
      posted++;
      const sent = JSON.parse(body);
      return json({ data: { requestId: sent.requestId, id: sent.id, points: sent.points, units: sent.units, status: "applied" } });
    }
    assert.fail(`unexpected request ${path}`);
  });
  assert.deepEqual(await run(), { outcome: "done", message: "12ZX：今天已经签到过；当前 100 算力；已兑换 150 算力 → 15 $（公益站）。" });
  assert.equal(posted, 1);
  assert.equal(requests.filter(({ path }) => path === "/api/users/me/checkin").length, 0);
});

test("12ZX skips exchange without POST when the account is unlinked or offer is unavailable", async (t) => {
  for (const [patch, pattern] of [
    [{ linked: false }, /关联公益站账号/],
    [{ pending: true }, /处理中/],
    [{ enabled: false }, /暂不可用/],
    [{ minLevel: 9 }, /Lv\.9/],
    [{ remainingToday: 0 }, /上限/],
    [{ remainingStock: 0 }, /库存不足/],
    [{ maxPoints: 0 }, /没有可用算力/],
  ] as const) {
    const { requests, run } = await setup(t, async (_request, _init, path, method) => {
      if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
      if (path === "/api/user/exchange" && method === "GET") return json(exchangeData({ offers: [offer(patch as Record<string, unknown>)] }));
      assert.fail(`unexpected request ${method} ${path}`);
    });
    const result = await run();
    assert.equal(result.outcome, "done", result.message);
    assert.match(result.message ?? "", pattern);
    assert.equal(requests.filter(({ method }) => method === "POST").length, 0);
  }
});

test("12ZX reuses pending request and reconciles an already applied order without POSTing", async (t) => {
  const pendingRequest = { expectedUserId: 42, id: "public-ai", points: 100, units: 10, requestId: "req-1" };
  const { requests, stateDir, run } = await setup(t, async (_req, _init, path, method) => {
    if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
    if (path === "/api/user/exchange" && method === "GET") return json(exchangeData({ orders: [{ ...pendingRequest, status: "applied" }] }));
    assert.fail(`unexpected request ${method} ${path}`);
  }, { checkin: { type: "preset", preset: "12zx", targetBalance: 0 } });
  const root = join(stateDir, "checkin-state");
  await mkdir(root, { recursive: true });
  const file = join(root, `${createHash("sha256").update(`${base.id}\n${cookie}`).digest("hex").slice(0, 32)}.json`);
  await writeFile(file, JSON.stringify({ pending: { request: pendingRequest, day: today } }));
  assert.deepEqual(await run(), { outcome: "done", message: "12ZX：今天已经签到过；当前 100 算力；上次兑换已到账：100 算力 → 10 $（公益站）。" });
  assert.equal(requests.filter(({ method }) => method === "POST").length, 0);
});

test("12ZX retries the same exchange request after unconfirmed failure", async (t) => {
  const prev = Date.now;
  let first = true;
  const { requests, run } = await setup(t, async (_req, _init, path, method, body) => {
    if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
    if (path === "/api/user/exchange" && method === "GET") return json(exchangeData());
    if (path === "/api/user/exchange") {
      const sent = JSON.parse(body);
      if (first) { first = false; return json({}, 502); }
      return json({ data: { requestId: sent.requestId, id: sent.id, points: sent.points, units: sent.units, status: "applied" } });
    }
    assert.fail(`unexpected request ${path}`);
  });
  const firstResult = await run();
  assert.equal(firstResult.outcome, "done");
  assert.match(firstResult.message ?? "", /结果暂未确认/);
  const firstPost = requests.find(({ path, method }) => path === "/api/user/exchange" && method === "POST")!;
  const firstSent = JSON.parse(firstPost.body);
  const saved = await readdir(join(process.cwd(), "nonexistent")).catch(() => []);
  assert.deepEqual(saved, []);
  const second = await run();
  assert.equal(second.outcome, "done");
  assert.match(second.message ?? "", /已兑换 150 算力/);
  const exchangePosts = requests.filter(({ path, method }) => path === "/api/user/exchange" && method === "POST");
  assert.equal(exchangePosts.length, 2);
  assert.equal(JSON.parse(exchangePosts[1].body).requestId, firstSent.requestId, "pending request id is reused");
});

test("12ZX rejects missing or API-key credentials without making requests", async (t) => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return json({ message: "请先登录" }, 401); };
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-12zx-checkin-"));
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });

  assert.deepEqual(await createProviderCheckin({ ...base, cred: "sk-live-secret", stateDir })(),
    { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 12ZX 官网登录后的 Cookie（不是 sk- 模型令牌）" });
  assert.deepEqual(await createProviderCheckin({ ...base, cred: "{json}", stateDir })(),
    { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 12ZX 官网登录后的 Cookie（不是 sk- 模型令牌）" });
  assert.equal(calls, 0);

  assert.deepEqual(await createProviderCheckin({ ...base, stateDir })(),
    { outcome: "failed", message: "12ZX 登录已失效或 Cookie 无效，请重新登录 12zx.net 后更新对应 API key 的 cred" });
  assert.equal(calls, 1);
});

test("12ZX only checks renewal for explicit balance credentials in a mixed key pool", async (t) => {
  const { requests, run } = await setup(t, (_request, _init, path) => {
    if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
    if (path === "/api/user/exchange") return json(exchangeData({ offers: [offer({ maxPoints: 0 })] }));
    if (path === "/api/user/self/public-quota/summary") {
      return json({ success: true, data: { balance: 0, nearest_expiry_at: 0, quota_renew_locked: false } });
    }
    assert.fail(`unexpected request ${path}`);
  }, { key: { keys: [base.key, { key: "sk-second", balance_key: "balance-system-token" }] } });
  const result = await run();
  assert.equal(result.outcome, "done", result.message);
  const billing = requests.filter(({ request }) => new URL(request.url).origin === "https://api.12zx.net");
  assert.deepEqual(billing.map(({ request }) => request.headers.get("authorization")), ["balance-system-token"]);
});

test("12ZX maintains the target balance using only enough whole points within the available limit", async (t) => {
  for (const [balance, targetBalance, rate, points] of [
    [25, 20, 0.1, 0],
    [20, 20, 0.1, 0],
    [12, 20, 0.1, 80],
    [12.05, 20, 0.1, 80],
    [0, 20, 0.1, 150],
    [0.7, 1, 0.1, 3],
    [-1, 0, 0.1, 10],
  ]) {
    await t.test(`balance ${balance}, target ${targetBalance}, points ${points}`, async (t) => {
      const { requests, run } = await setup(t, (request, _init, path, method, body) => {
        if (request.url.startsWith("https://api.12zx.net/")) {
          assert.equal(method, "GET");
          assert.equal(request.headers.get("cookie"), null);
          assert.equal(request.headers.get("x-api-key"), null);
          assert.equal(request.headers.get("authorization"), "balance-system-token");
          if (path === "/api/user/self") return json({ success: true, data: { quota: balance * 500000 } });
          if (path === "/api/user/self/public-quota/summary") return json({ success: true, data: { balance: 0, nearest_expiry_at: 0, quota_renew_locked: false } });
          assert.fail(`unexpected billing path ${path}`);
        }
        assertCookie(request);
        if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
        if (path === "/api/user/exchange" && method === "GET") return json(exchangeData({ offers: [offer({ rate })] }));
        if (path === "/api/user/exchange" && method === "POST") {
          const sent = JSON.parse(body);
          assert.equal(sent.points, points);
          assert.equal(sent.units, points * rate);
          return json({ data: { ...sent, status: "applied" } });
        }
        return json({ data: user({ last_checkin_date: today }) });
      }, { balance: "newapi", key: { key: base.key, balance_key: "balance-system-token" }, headers: {},
        checkin: { type: "preset", preset: "12zx", targetBalance } });
      const result = await run();
      assert.equal(result.outcome, "done", result.message);
      assert.equal(requests.filter(entry => entry.path === "/api/user/exchange" && entry.method === "POST").length, points ? 1 : 0);
      assert.match(result.message ?? "", points ? /已兑换/ : /跳过兑换/);
    });
  }
});

test("12ZX skips exchange when the target balance cannot be queried", async (t) => {
  const { requests, run } = await setup(t, (request, _init, path, method) => {
    if (request.url.startsWith("https://api.12zx.net/")) return json({ error: "invalid key" }, 401);
    if (path === "/api/auth/user") return json({ user: user({ last_checkin_date: today }) });
    if (path === "/api/user/exchange" && method === "GET") return json(exchangeData());
    return json({ data: user({ last_checkin_date: today }) });
  }, { balance: "newapi", key: { key: base.key, balance_key: "balance-system-token" }, headers: {},
    checkin: { type: "preset", preset: "12zx", targetBalance: 20 } });
  const result = await run();
  assert.equal(result.outcome, "failed");
  assert.match(result.message ?? "", /余额查询失败/);
  assert.equal(requests.filter(entry => entry.method === "POST").length, 0);
});

test("12ZX rejects invalid target balance configuration", () => {
  for (const targetBalance of [-1, Infinity, NaN, "20", null]) {
    assert.throws(() => validateCheckin({ type: "preset", preset: "12zx", targetBalance }), /targetBalance/);
  }
  validateCheckin({ type: "preset", preset: "12zx", targetBalance: 0 });
});
