import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { presets } from "../lib/checkin/registry.ts";
import type { CheckinContext, CheckinSession } from "../lib/checkin/types.ts";

const preset = await presets.get("chatflowsai").load();
const base = { id: "chatflowsai-checkin", baseURL: "https://sub.example/v1", key: "inference-secret", cred: "initial-refresh-token", models: { test: {} },
  headers: { cookie: "inference-cookie", "x-api-key": "inference-api-key", "user-agent": "configured-agent" },
  checkin: { type: "preset", preset: "chatflowsai" } as const };
const envelope = (data: unknown, status = 200, extra: Record<string, unknown> = {}) => Response.json({ code: 0, data, ...extra }, { status });
const state = (patch: { enabled?: boolean; can_checkin?: boolean; checked_in?: boolean } = {}) => ({ enabled: true, can_checkin: false, checked_in: true,
  next_reset_at: "2027-01-01T00:00:00Z", streak: 4, ...patch });

type RecordedRequest = { request: Request; init: RequestInit; path: string; method: string };
type Responder = (request: Request, init: RequestInit, requests: RecordedRequest[]) => Promise<Response>;

async function withMock(t: TestContext, config: Partial<typeof base>, respond: Responder) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-chatflowsai-checkin-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const original = globalThis.fetch, requests: RecordedRequest[] = [];
  let botReply = "签到成功！+3 额度，当前余额：218.81410594";
  globalThis.fetch = async (request: RequestInfo | URL, init: RequestInit = {}) => {
    const url = request instanceof Request ? request.url : request instanceof URL ? request.href : request;
    const recorded = { request: request instanceof Request ? request : new Request(request, init), init,
      path: new URL(url).pathname, method: init?.method ?? (request instanceof Request ? request.method : "GET") };
    requests.push(recorded);
    return respond(recorded.request, init, requests);
  };
  t.after(() => { globalThis.fetch = original; });
  const context: CheckinContext = { id: base.id, baseURL: base.baseURL, baseURLs: [base.baseURL], protocol: "responses",
    key: base.key, keys: [base.key], credential: config.cred ?? base.cred, refreshToken: config.cred ?? base.cred,
    headers: new Headers(), provider: undefined, signal: new AbortController().signal, queryBalance: async () => 0,
    async fetch(input, init) { return globalThis.fetch(input, init); },
    telegram: {
      async sendMessage(peer, text) {
        assert.deepEqual(peer, { username: "@chatuserfl_bot", botId: "9024075701" });
        assert.equal(text, "/checkin");
        return { id: 1, text, out: true, buttons: [] };
      },
      async waitForReply(_peer, afterId) {
        assert.equal(afterId, 1);
        return { id: 2, text: botReply, out: false, buttons: [] };
      },
      async getMessages() { assert.fail("unexpected history read"); },
      async clickButton() { assert.fail("unexpected button click"); },
    },
  };
  const session: CheckinSession = { accessToken: "", refreshToken: context.refreshToken,
    async save(tokens) { Object.assign(session, tokens); } };
  const run = async () => {
    try { return await preset.run({ ...context, http1Only: false,
      stateDir, balanceCredentials: [], redact() {}, withSession: handler => handler(context, session) }); }
    catch { return { outcome: "failed" as const, message: "签到请求失败" }; }
  };
  return { requests, run, setBotReply(text: string) { botReply = text; } };
}

function assertAuth(request: Request, expected: string | null) {
  assert.equal(request.headers.get("authorization"), expected);
  assert.equal(request.headers.get("cookie"), null);
  assert.equal(request.headers.get("x-api-key"), null);
  assert.equal(request.headers.get("user-agent"), null);
  assert.equal(request.headers.get("x-user-ui-request"), "1");
}

test("ChatflowsAI refreshes, persists rotated credentials, and claims with status confirmation", async (t) => {
  let checkedIn = false;
  const { requests, run, setBotReply } = await withMock(t, {}, async (request, _init, all) => {
    const path = new URL(request.url).pathname;
    assert.equal(new URL(request.url).origin, "https://sub.example");
    if (path.endsWith("/auth/refresh")) {
      assert.equal(request.method, "POST");
      assertAuth(request, null);
      assert.deepEqual(await request.json(), { refresh_token: all.filter((r) => r.path.endsWith("/auth/refresh")).length === 1
        ? "initial-refresh-token" : "rotated-refresh-token" });
      return envelope({ access_token: "access-token", refresh_token: "rotated-refresh-token", expires_in: 3600 });
    }
    if (path === "/api/checkin/status") return envelope(checkedIn ? state() : state({ checked_in: false, can_checkin: true }));
    if (path === "/api/checkin") {
      assert.equal(request.method, "POST");
      assertAuth(request, "Bearer access-token");
      assert.equal(await request.text(), "");
      checkedIn = true;
      return envelope({ amount: "50" });
    }
    assert.fail(`unexpected request ${request.url}`);
  });

  assert.deepEqual(await run(), { outcome: "claimed", credit: 3, streak: 4,
    message: "签到成功！+3 额度，当前余额：218.81410594", until: "2027-01-01T00:00:00.000Z" });
  assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), [
    "POST /api/v1/auth/refresh", "GET /api/checkin/status", "POST /api/checkin", "GET /api/checkin/status",
  ]);
  setBotReply("今天已经签到");
  const webRequests = requests.length;
  assert.deepEqual(await run(), { outcome: "done", message: "今天已经签到" });
  assert.equal(requests.length, webRequests, "later check-ins only contact Telegram");
  assert.equal(requests.filter((request) => request.path.endsWith("/auth/refresh")).length, 1);
});

test("ChatflowsAI does not claim paused, completed, or ineligible states", async (t) => {
  let current = state();
  const { requests, run } = await withMock(t, {}, async (request) => {
    if (new URL(request.url).pathname.endsWith("/auth/refresh"))
      return envelope({ access_token: "access", refresh_token: "rotated", expires_in: 3600 });
    return envelope(current);
  });
  assert.equal((await run()).outcome, "done");
  current = state({ enabled: false, checked_in: false, can_checkin: false });
  assert.equal((await run()).outcome, "inactive");
  current = state({ checked_in: false, can_checkin: false });
  assert.equal((await run()).outcome, "ineligible");
  assert.equal(requests.some((request) => request.path === "/api/checkin"), false);
});

test("ChatflowsAI retries after definite 401 only and does not replay ambiguous claim failures", async (t) => {
  let refreshes = 0, claims = 0, mode = "prime";
  const { requests, run } = await withMock(t, {}, async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/auth/refresh")) {
      refreshes++;
      return envelope({ access_token: `access-${refreshes}`, refresh_token: `refresh-${refreshes}`, expires_in: 3600 });
    }
    if (path === "/api/checkin/status") return envelope(mode === "prime" ? state() : state({ checked_in: false, can_checkin: true }));
    if (path === "/api/checkin") {
      claims++;
      if (mode === "401" && claims === 1) return envelope({}, 401);
      if (mode === "network") throw new Error("secret access token");
      return envelope({ amount: 5 });
    }
    assert.fail(`unexpected request ${request.url}`);
  });
  assert.equal((await run()).outcome, "done", "the initial call establishes a saved access session");
  mode = "401";
  assert.equal((await run()).outcome, "claimed");
  assert.equal(claims, 2, "a definite 401 permits one refreshed retry");
  mode = "network";
  const before = claims;
  const result = await run();
  assert.equal(result.outcome, "failed");
  assert.equal(claims, before + 1);
  assert.doesNotMatch(JSON.stringify(result), /secret access token|refresh-\d/);
  assert.equal(requests.filter((request) => request.path === "/api/checkin").length, claims);
});

test("ChatflowsAI malformed refresh responses never call panel APIs", async (t) => {
  const { requests, run } = await withMock(t, {}, async (request) => {
    assert.equal(new URL(request.url).pathname, "/api/v1/auth/refresh");
    assertAuth(request, null);
    return envelope({ access_token: "partial-secret", refresh_token: "", expires_in: 3600 });
  });
  assert.deepEqual(await run(), { outcome: "failed", message: "ChatflowsAI refresh token 换取 access token 失败，请检查 refresh token" });
  assert.equal(requests.length, 1);
});
