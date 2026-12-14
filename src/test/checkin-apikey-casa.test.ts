import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";

const base = { id: "apikey-casa-checkin", baseURL: "https://casa.example/deploy/v1", key: "inference-secret", cred: "initial-refresh-token",
  models: { test: {} }, headers: { cookie: "inference-cookie", "x-api-key": "inference-key" },
  checkin: { type: "preset", preset: "apikey-casa" } as const };
const envelope = (data: unknown, status = 200) => Response.json({ code: 0, data }, { status });

type RecordedRequest = { request: Request; init: RequestInit; path: string; method: string };
type Responder = (request: Request, init: RequestInit, requests: RecordedRequest[]) => Promise<Response>;

async function setup(t: TestContext, respond: Responder) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-apikey-casa-checkin-"));
  const original = globalThis.fetch, requests: RecordedRequest[] = [];
  globalThis.fetch = async (request: Request, init: RequestInit) => {
    requests.push({ request, init, path: new URL(request.url).pathname, method: request.method });
    return respond(request, init, requests);
  };
  t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
  return { requests, stateDir, run: createProviderCheckin({ ...base, stateDir }) };
}

function assertAuth(request: Request, expected: string | null) {
  assert.equal(request.headers.get("authorization"), expected);
  assert.equal(request.headers.get("cookie"), null);
  assert.equal(request.headers.get("x-api-key"), null);
}

test("apikey.casa refreshes the web credential, persists rotation, and claims the daily reward", async (t) => {
  let checkedIn = false;
  const { requests, stateDir, run } = await setup(t, async (request) => {
    assert.equal(new URL(request.url).origin, "https://casa.example");
    assert.match(new URL(request.url).pathname, /^\/deploy\/api\/v1\//);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/auth/refresh")) {
      assert.equal(request.method, "POST");
      assertAuth(request, null);
      assert.deepEqual(await request.json(), { refresh_token: "initial-refresh-token" });
      return envelope({ access_token: "panel-access-token", refresh_token: "rotated-refresh-token" });
    }
    assertAuth(request, "Bearer panel-access-token");
    if (path.endsWith("/redeem/checkin")) {
      if (request.method === "GET") return envelope({ checked_in: checkedIn, reward: 1.25 });
      checkedIn = true;
      return envelope({ checked_in: true, reward: 1.25 });
    }
    assert.fail(`unexpected request ${request.url}`);
  });

  assert.deepEqual(await run(), { outcome: "claimed", credit: 1.25, message: "签到成功，获得 $1.25 余额" });
  assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), [
    "POST /deploy/api/v1/auth/refresh", "GET /deploy/api/v1/redeem/checkin", "POST /deploy/api/v1/redeem/checkin",
  ]);
  const [record] = (await readdir(join(stateDir, "checkin"))).filter((name) => name.endsWith(".json"));
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, "checkin", record), "utf8")).value,
    { accessToken: "panel-access-token", refreshToken: "rotated-refresh-token" });
  assert.deepEqual(await createProviderCheckin({ ...base, stateDir })(), {
    outcome: "done", message: "今日已完成签到（今日奖励 $1.25）",
  });
  assert.equal(requests.filter(({ path }) => path.endsWith("/auth/refresh")).length, 1);
});

test("apikey.casa refreshes once after explicit 401 and recognizes inactive and malformed status", async (t) => {
  let refreshes = 0, statusRequests = 0, mode = "401";
  const { requests, stateDir, run } = await setup(t, async (request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/auth/refresh")) {
      refreshes++;
      assert.deepEqual(await request.json(), { refresh_token: refreshes === 1 ? "initial-refresh-token" : "rotated-refresh-token" });
      return envelope({ access_token: `access-${refreshes}`, refresh_token: "rotated-refresh-token" });
    }
    statusRequests++;
    if (mode === "401" && statusRequests === 2) return envelope({}, 401);
    if (mode === "inactive") return envelope({ checked_in: false, reward: 0 });
    if (mode === "malformed") return envelope({ checked_in: "false", reward: 2 });
    return envelope({ checked_in: true, reward: 2 });
  });

  assert.equal((await run()).outcome, "done");
  assert.equal(refreshes, 1);
  assert.equal((await createProviderCheckin({ ...base, stateDir })()).outcome, "done");
  assert.equal(refreshes, 2, "explicit 401 refreshes the saved token once and retries the status read");
  mode = "inactive";
  assert.equal((await run()).outcome, "inactive");
  mode = "malformed";
  assert.equal((await run()).outcome, "failed");
  assert.equal(refreshes, 2);
  assert.ok(requests.length > 0);
});
