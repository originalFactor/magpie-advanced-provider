import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";
const base = { id: "omniai-checkin", baseURL: "https://sub.example/v1", key: "inference-secret", cred: "initial-refresh-token", models: { test: {} },
    headers: { cookie: "inference-cookie", "x-api-key": "inference-api-key", "user-agent": "configured-agent" },
    checkin: { type: "preset", preset: "omniai" } };
const envelope = (data, status = 200, extra = {}) => Response.json({ code: 0, data, ...extra }, { status });
const checked = () => ({ enabled: true, checked_in: true, next_reset_at: "2027-01-01T00:00:00Z", streak: 4 });
async function withMock(t, config, respond) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-omniai-checkin-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const original = globalThis.fetch, requests = [];
    globalThis.fetch = async (request, init) => {
        requests.push({ request, init, path: new URL(request.url).pathname, method: request.method });
        return respond(request, init, requests);
    };
    t.after(() => { globalThis.fetch = original; });
    return { requests, run: createProviderCheckin({ ...base, ...config, stateDir }) };
}
function assertAuth(request, expected) {
    assert.equal(request.headers.get("authorization"), expected);
    assert.equal(request.headers.get("cookie"), null);
    assert.equal(request.headers.get("x-api-key"), null);
    assert.equal(request.headers.get("user-agent"), null);
}
test("OmniAI refresh-token credential is exchanged, rotated, persisted, and reused", async (t) => {
    let checkedIn = false;
    const { requests, run } = await withMock(t, {}, async (request, _init, all) => {
        const path = new URL(request.url).pathname;
        assert.equal(new URL(request.url).origin, "https://sub.example");
        if (path.endsWith("/auth/refresh")) {
            assert.equal(request.method, "POST");
            assertAuth(request, null);
            assert.equal(request.headers.get("accept-language"), "zh");
            assert.equal(request.headers.get("x-user-ui-request"), "1");
            assert.deepEqual(await request.json(), { refresh_token: all.filter((r) => r.path.endsWith("/auth/refresh")).length === 1
                    ? "initial-refresh-token" : "rotated-refresh-token" });
            return envelope({ access_token: all.length < 2 ? "access-token-1" : "access-token-2",
                refresh_token: all.length < 2 ? "rotated-refresh-token" : "rotated-refresh-token-2", expires_in: 3600 });
        }
        if (path.endsWith("/checkin/status")) {
            assertAuth(request, "Bearer access-token-1");
            return envelope(checkedIn ? checked() : { enabled: true, checked_in: false, can_checkin: true });
        }
        if (path.endsWith("/checkin")) {
            assertAuth(request, "Bearer access-token-1");
            assert.equal(request.method, "POST");
            assert.equal(request.headers.get("content-type"), null);
            assert.equal(await request.text(), "");
            checkedIn = true;
            return envelope({ amount: "10.2500", next_reset_at: "2027-01-01T00:00:00Z", streak: 5 });
        }
        assert.fail(`unexpected request ${request.url}`);
    });
    assert.deepEqual(await run(), { outcome: "claimed", credit: 10.25, streak: 5,
        message: "签到成功，获得 $10.25 站内调用额度", until: "2027-01-01T00:00:00.000Z" });
    assert.deepEqual(requests.map(({ method, path }) => `${method} ${path}`), [
        "POST /api/v1/auth/refresh", "GET /api/checkin/status", "POST /api/checkin",
    ]);
    assert.deepEqual(await run(), { outcome: "done", streak: 4, message: "今日已签到", until: "2027-01-01T00:00:00.000Z" });
    assert.equal(requests.filter((request) => request.path.endsWith("/auth/refresh")).length, 1, "saved unexpired access token is reused across invocations");
    assertAuth(requests.at(-1).request, "Bearer access-token-1");
});
test("OmniAI proactively refreshes expired saved credentials and persists rotations before use", async (t) => {
    let refreshes = 0;
    const { requests, run } = await withMock(t, {}, async (request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/auth/refresh")) {
            assertAuth(request, null);
            const body = await request.json();
            assert.equal(body.refresh_token, refreshes === 0 ? "initial-refresh-token" : `refresh-${refreshes}`);
            refreshes++;
            return envelope({ access_token: `access-${refreshes}`, refresh_token: `refresh-${refreshes}`,
                expires_in: refreshes === 1 ? 0.000001 : 3600 });
        }
        if (path.endsWith("/checkin/status")) {
            assertAuth(request, `Bearer access-${refreshes}`);
            return envelope(checked());
        }
        assert.fail(`unexpected request ${request.url}`);
    });
    assert.equal((await run()).outcome, "done");
    assert.equal((await run()).outcome, "done");
    assert.equal(refreshes, 2, "expired access token causes a refresh before the next status request");
    assertAuth(requests.at(-1).request, "Bearer access-2");
});
test("OmniAI retries once after definite 401 with persisted rotated refresh token", async (t) => {
    let invocation = 0, claimCalls = 0, refreshCalls = 0;
    const { requests, run } = await withMock(t, {}, async (request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/auth/refresh")) {
            assertAuth(request, null);
            const body = await request.json();
            assert.equal(body.refresh_token, refreshCalls === 0 ? "initial-refresh-token" : "rotated-refresh-token");
            refreshCalls++;
            return envelope({ access_token: refreshCalls === 1 ? "access-1" : "access-2",
                refresh_token: "rotated-refresh-token", expires_in: 3600 });
        }
        if (path.endsWith("/checkin/status")) {
            assertAuth(request, "Bearer access-1");
            invocation++;
            return envelope(invocation === 1 ? checked() : { enabled: true, checked_in: false, can_checkin: true });
        }
        if (path.endsWith("/checkin")) {
            claimCalls++;
            assertAuth(request, claimCalls === 1 ? "Bearer access-1" : "Bearer access-2");
            return claimCalls === 1 ? envelope({}, 401) : envelope({ amount: 2 });
        }
        assert.fail(`unexpected request ${request.url}`);
    });
    assert.equal((await run()).outcome, "done");
    assert.equal((await run()).outcome, "claimed");
    assert.equal(refreshCalls, 2);
    assert.equal(claimCalls, 2, "a definite 401 is retried once, not an ambiguous failure");
    assert.deepEqual(requests.filter((request) => request.path.endsWith("/auth/refresh")).map((request) => request.method), ["POST", "POST"]);
});
test("OmniAI malformed refresh responses never call the account API or leak secrets", async (t) => {
    const { requests, run } = await withMock(t, {}, async (request) => {
        assert.equal(new URL(request.url).pathname, "/api/v1/auth/refresh");
        assertAuth(request, null);
        return Response.json({ code: 0, data: { access_token: "partial-access-secret", refresh_token: "", expires_in: 3600 } });
    });
    const result = await run();
    assert.deepEqual(result, { outcome: "failed", message: "OmniAI refresh token 换取 access token 失败，请检查 refresh token" });
    assert.equal(requests.length, 1);
    assert.doesNotMatch(JSON.stringify(result), /secret|initial-refresh-token/);
});
test("OmniAI 409 duplicate, paused, CAPTCHA, and ambiguous network errors are handled safely", async (t) => {
    let mode = "duplicate", claims = 0;
    const { requests, run } = await withMock(t, {}, async (request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/auth/refresh"))
            return envelope({ access_token: "access", refresh_token: "rotated", expires_in: 3600 });
        if (path.endsWith("/checkin/status")) {
            if (mode === "paused")
                return Response.json({ code: 3, message: "每日签到已暂停", data: { next_reset_at: "2027-01-01T00:00:00Z" } }, { status: 403 });
            if (mode === "captcha")
                return Response.json({ code: 3, reason: "CAPTCHA_REQUIRED", data: {} }, { status: 403 });
            return envelope({ enabled: true, checked_in: false, can_checkin: true });
        }
        claims++;
        if (mode === "network")
            throw new Error("private body and access");
        return envelope({}, 409);
    });
    assert.equal((await run()).outcome, "done");
    mode = "paused";
    assert.equal((await run()).outcome, "inactive");
    mode = "captcha";
    assert.equal((await run()).outcome, "captcha");
    mode = "network";
    const before = claims;
    const failure = await run();
    assert.equal(failure.outcome, "failed");
    assert.equal(claims, before + 1, "network error does not replay claim POST");
    assert.doesNotMatch(JSON.stringify(failure), /private body|access/);
    assert.equal(requests.filter((request) => request.path.endsWith("/checkin")).length, 2);
});
