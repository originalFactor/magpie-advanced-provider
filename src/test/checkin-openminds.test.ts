import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import type { UpstreamInit } from "../lib/upstream-fallback.ts";

const base = { id: "openminds-checkin", baseURL: "https://openminds.one/v1", key: "inference-secret", cred: "initial-refresh-token",
  models: { test: {} }, headers: { cookie: "inference-cookie", "x-api-key": "inference-api-key", "user-agent": "configured-agent" },
  checkin: { type: "preset", preset: "openminds" } as const };
const envelope = (data: unknown, status = 200) => Response.json({ code: 0, data }, { status });
const status = (patch: Record<string, unknown> = {}) => envelope({ enabled: true, claimed_today: false, available: 1.5, target_usd: 10,
  balance: 4, bonus_left: 0, claimed_amount: 0, ...patch });

type RecordedRequest = { request: Request; init: UpstreamInit; path: string; method: string };
type Responder = (request: Request, init: UpstreamInit, requests: RecordedRequest[]) => Promise<Response>;

async function setup(t: TestContext, respond: Responder, config: Partial<typeof base> = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-openminds-checkin-"));
  const original = globalThis.fetch, requests: RecordedRequest[] = [];
  globalThis.fetch = async (request: Request, init: UpstreamInit) => {
    const entry = { request, init, path: new URL(request.url).pathname, method: request.method };
    requests.push(entry);
    return respond(request, init, requests);
  };
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
  return { requests, stateDir, run: createProviderCheckin({ ...base, ...config, stateDir }) };
}

function assertAuth(request: Request, expected: string | null) {
  assert.equal(request.headers.get("authorization"), expected);
  assert.equal(request.headers.get("cookie"), null);
  assert.equal(request.headers.get("x-api-key"), null);
  assert.notEqual(request.headers.get("user-agent"), "configured-agent");
}

const posts = (requests: RecordedRequest[]) =>
  requests.filter(({ method }) => method === "POST").map(({ path }) => path);

test("OpenMinds preset exchanges the refresh token, persists rotation, and fills the daily quota once", async (t) => {
  let claimed = false;
  const { requests, stateDir, run } = await setup(t, async (request, init) => {
    assert.equal(new URL(request.url).origin, "https://openminds.one");
    assert.equal(init.redirect, "error");
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/auth/refresh") {
      assert.equal(request.method, "POST");
      assertAuth(request, null);
      assert.deepEqual(await request.json(), { refresh_token: "initial-refresh-token" });
      return envelope({ access_token: "console-jwt", refresh_token: "rotated-refresh-token", expires_in: 3600, user: { id: "7" } });
    }
    assertAuth(request, "Bearer console-jwt");
    if (path === "/claim/api/status") return claimed
      ? status({ claimed_today: true, claimed_amount: 4.5, available: 0 }) : status();
    if (path === "/claim/api/daily") {
      assert.equal(request.method, "POST");
      assert.deepEqual(await request.json(), {});
      claimed = true;
      return envelope({ amount: 4.5 });
    }
    assert.fail(`unexpected request ${request.url}`);
  });

  assert.deepEqual(await run(), { outcome: "claimed", credit: 4.5, message: "OpenMinds 每日补满成功" });
  assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), [
    "POST /api/v1/auth/refresh", "GET /claim/api/status", "POST /claim/api/daily",
  ]);
  const [record] = (await readdir(join(stateDir, "checkin"))).filter((name) => name.endsWith(".json"));
  const saved = JSON.parse(await readFile(join(stateDir, "checkin", record), "utf8")).value;
  assert.equal(saved.accessToken, "console-jwt");
  assert.equal(saved.refreshToken, "rotated-refresh-token");
  assert.ok(saved.accessExpiresAt > Date.now());
  assert.deepEqual(await run(), { outcome: "done", credit: 4.5, message: "今日已完成补满" });
  assert.equal(requests.filter(({ path }) => path === "/claim/api/daily").length, 1, "already claimed never POSTs again");
  assert.equal(requests.filter(({ path }) => path === "/api/v1/auth/refresh").length, 1, "saved unexpired access token is reused");
});

test("OpenMinds never POSTs daily when disabled, below the minimum, or when status is malformed", async (t) => {
  let current = status({ enabled: false });
  const { requests, run } = await setup(t, async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/auth/refresh") return envelope({ access_token: "console-jwt", refresh_token: "rotated-refresh-token", expires_in: 3600 });
    if (path !== "/claim/api/status") assert.fail(`unexpected request ${request.url}`);
    return current;
  });
  assert.deepEqual(await run(), { outcome: "inactive", message: "OpenMinds 每日补满已关闭" });
  current = status({ available: 0 });
  assert.deepEqual(await run(), { outcome: "done", message: "今日暂无可补额度" });
  current = status({ available: null });
  assert.equal((await run()).outcome, "failed");
  assert.deepEqual(posts(requests), ["/api/v1/auth/refresh"], "only the token exchange POSTs");
});

test("OpenMinds exchanges an expired saved access token before the next call and fails when refresh is rejected", async (t) => {
  let refreshes = 0, rejectRefresh = false;
  const { requests, stateDir, run } = await setup(t, async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/auth/refresh") {
      refreshes++;
      assertAuth(request, null);
      if (rejectRefresh) return envelope({ message: "login expired" }, 401);
      assert.deepEqual(await request.json(), { refresh_token: refreshes === 1 ? "initial-refresh-token" : "rotated-refresh-token" });
      return envelope({ access_token: `access-${refreshes}`, refresh_token: "rotated-refresh-token",
        expires_in: refreshes === 1 ? 0.000001 : 3600 });
    }
    if (path !== "/claim/api/status") assert.fail(`unexpected request ${request.url}`);
    assertAuth(request, `Bearer access-${refreshes}`);
    return status({ available: 0 });
  });
  assert.deepEqual(await run(), { outcome: "done", message: "今日暂无可补额度" });
  assert.deepEqual(await run(), { outcome: "done", message: "今日暂无可补额度" });
  assert.equal(refreshes, 2, "an expired access token is exchanged before the next status read");

  rejectRefresh = true;
  const failing = await createProviderCheckin({ ...base, cred: "bad-refresh", stateDir });
  assert.deepEqual(await failing(), { outcome: "failed", message: "OpenMinds 官网 refresh token 换取 access token 失败，请检查 refresh token" });
  assert.equal(refreshes, 3);
});

test("OpenMinds does not resend an ambiguous daily POST and reconciles it via status", async (t) => {
  let claimed = false;
  const { requests, run } = await setup(t, async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/auth/refresh") return envelope({ access_token: "console-jwt", refresh_token: "initial-refresh-token", expires_in: 3600 });
    if (path === "/claim/api/status") return claimed ? status({ claimed_today: true, claimed_amount: 3, available: 0 }) : status();
    if (path === "/claim/api/daily") {
      claimed = true;
      return envelope({ message: "upstream error" }, 502);
    }
    assert.fail(`unexpected request ${request.url}`);
  });
  assert.deepEqual(await run(), { outcome: "claimed", credit: 3, message: "OpenMinds 每日补满成功" });
  assert.equal(requests.filter(({ path }) => path === "/claim/api/daily").length, 1, "ambiguous POST is never replayed");
  assert.deepEqual(requests.filter(({ path }) => path === "/claim/api/status").map(({ method }) => method), ["GET", "GET"],
    "reads reconcile state before and after the ambiguous POST");
});

test("OpenMinds rejects missing credentials as ineligible and requires the openminds.one base", async (t) => {
  const { requests, run } = await setup(t, async () => Response.json({}, { status: 500 }));
  assert.deepEqual(await createProviderCheckin({ ...base, cred: "", stateDir: tmpdir() + "/unused-openminds" })(),
    { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 OpenMinds 官网 refresh token" });
  assert.equal(requests.length, 0);
  const other = createProviderCheckin({ ...base, baseURL: "https://other.example/v1", stateDir: tmpdir() + "/unused-openminds-2" });
  const result = await other();
  assert.equal(result.outcome, "failed");
  assert.deepEqual(requests, [], "a non-openminds.one base never reaches the console");
});
