import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";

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
  globalThis.fetch = async (request: Request, init: RequestInit) => {
    requests.push({ request, init, path: new URL(request.url).pathname, method: request.method });
    return respond(request, init, requests);
  };
  t.after(() => { globalThis.fetch = original; });
  return { requests, run: createProviderCheckin({ ...base, ...config, stateDir }) };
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
  const { requests, run } = await withMock(t, {}, async (request, _init, all) => {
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

  assert.deepEqual(await run(), { outcome: "claimed", credit: 50, streak: 4,
    message: "签到成功，获得 50 额度", until: "2027-01-01T00:00:00.000Z" });
  assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), [
    "POST /api/v1/auth/refresh", "GET /api/checkin/status", "POST /api/checkin", "GET /api/checkin/status",
  ]);
  assert.deepEqual(await run(), { outcome: "done", streak: 4, message: "本轮已签到", until: "2027-01-01T00:00:00.000Z" });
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
