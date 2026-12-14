import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";
import { providerSettings } from "../lib/provider-config.js";
const credential = "zenshi_session=0123456789abcdef0123456789abcdef; unrelated=discard-me";
const base = { id: "zenshi-checkin", baseURL: "https://api.example/v1", key: "api-key", cred: credential, models: { test: {} },
    checkin: { type: "preset", preset: "zenshi" } };
const json = (payload, status = 200) => Response.json(payload, { status });
async function setup(t, respond) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-zenshi-checkin-"));
    const original = globalThis.fetch, requests = [];
    globalThis.fetch = async (request, init) => {
        requests.push({ url: new URL(request.url), headers: request.headers, method: request.method });
        return respond(new URL(request.url), request.headers, request.method, requests.length);
    };
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    return { requests, run: createProviderCheckin({ ...base, stateDir }) };
}
function state(claimed, rewardCents = 125) {
    return { checkin: { claimed, pending: false, rewardCents, ...(claimed ? { creditCents: rewardCents } : {}) } };
}
test("Zenshi preset validates, sends only its session cookie to the official host, and confirms a claim", async (t) => {
    assert.doesNotThrow(() => providerSettings(base, base.id));
    let checked = false;
    const { requests, run } = await setup(t, (url, headers, method) => {
        assert.equal(url.origin, "https://zenshi.cc.cd");
        assert.equal(headers.get("cookie"), "zenshi_session=0123456789abcdef0123456789abcdef");
        assert.equal(headers.get("authorization"), null);
        if (url.pathname === "/api/forum/platform/account")
            return json({ account: { id: "linked" } });
        if (url.pathname === "/api/forum/raffle" && method === "GET")
            return json({ event: { status: "ACTIVE" }, chancesAvailable: 0, today: {}, totalDraws: 0, recentDraws: [] });
        if (url.pathname === "/api/forum/daily-checkin" && method === "GET")
            return json(checked ? state(true) : state(false));
        if (url.pathname === "/api/forum/daily-checkin" && method === "POST") {
            checked = true;
            return json({ creditCents: 125 });
        }
        assert.fail(`Unexpected request ${url.href}`);
    });
    const result = await run();
    assert.equal(result.outcome, "claimed");
    assert.equal(result.credit, 1.25);
    assert.equal(requests.filter(({ method }) => method === "POST").length, 1);
    assert.equal((await run()).outcome, "done");
    assert.equal(requests.filter(({ method }) => method === "POST").length, 1);
});
test("Zenshi preset refuses credentials without zenshi_session before making requests", async (t) => {
    let requests = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => { requests++; throw new Error("unexpected request"); };
    t.after(() => { globalThis.fetch = original; });
    const run = createProviderCheckin({ ...base, cred: "other=value" });
    assert.equal((await run()).outcome, "ineligible");
    assert.equal(requests, 0);
});
test("Zenshi check-in also opens free point chests when already signed in", async (t) => {
    let totalDraws = 0;
    const chances = 2;
    const { requests, run } = await setup(t, (url, headers, method) => {
        assert.equal(headers.get("cookie"), "zenshi_session=0123456789abcdef0123456789abcdef");
        if (url.pathname === "/api/forum/platform/account")
            return json({ account: { id: "linked" } });
        if (url.pathname === "/api/forum/daily-checkin" && method === "GET")
            return json(state(true));
        if (url.pathname === "/api/forum/raffle" && method === "GET")
            return json({
                event: { status: "ACTIVE" }, chancesAvailable: chances - totalDraws, today: {}, totalDraws,
                recentDraws: Array.from({ length: totalDraws }, (_, index) => ({ id: `draw-${index + 1}` })),
            });
        if (url.pathname === "/api/forum/raffle/draw" && method === "POST") {
            totalDraws++;
            return json({ draw: { id: `draw-${totalDraws}`, pointsAwarded: totalDraws, status: "SETTLED" } });
        }
        assert.fail(`Unexpected request ${url.href}`);
    });
    const result = await run();
    assert.equal(result.outcome, "done");
    assert.match(result.message, /今日已签到.*宝箱开启 2 次，确认获得 3 点数/);
    assert.equal(requests.filter(({ url, method }) => url.pathname === "/api/forum/raffle/draw" && method === "POST").length, 2);
});
test("Zenshi chest draws are capped at 20 per check-in", async (t) => {
    let totalDraws = 0;
    const { run } = await setup(t, (url, _headers, method) => {
        if (url.pathname === "/api/forum/platform/account")
            return json({ account: { id: "linked" } });
        if (url.pathname === "/api/forum/daily-checkin" && method === "GET")
            return json(state(true));
        if (url.pathname === "/api/forum/raffle" && method === "GET")
            return json({
                event: { status: "ACTIVE" }, chancesAvailable: 21 - totalDraws, today: {}, totalDraws,
                recentDraws: Array.from({ length: totalDraws }, (_, index) => ({ id: `draw-${index + 1}` })),
            });
        if (url.pathname === "/api/forum/raffle/draw" && method === "POST") {
            totalDraws++;
            return json({ draw: { id: `draw-${totalDraws}`, pointsAwarded: 1, status: "SETTLED" } });
        }
        assert.fail(`Unexpected request ${url.href}`);
    });
    const result = await run();
    assert.equal(totalDraws, 20);
    assert.match(result.message, /宝箱开启 20 次，确认获得 20 点数；单次最多开启 20 次，仍有 1 次机会/);
});
test("Zenshi preset never repeats a POST after an unconfirmed result", async (t) => {
    let postCount = 0;
    const { requests, run } = await setup(t, (url, _headers, method) => {
        if (url.pathname === "/api/forum/platform/account")
            return json({ account: { id: "linked" } });
        if (url.pathname === "/api/forum/raffle" && method === "GET")
            return json({ event: { status: "ACTIVE" }, chancesAvailable: 0, today: {}, totalDraws: 0, recentDraws: [] });
        if (url.pathname === "/api/forum/daily-checkin" && method === "GET")
            return json(state(false));
        if (url.pathname === "/api/forum/daily-checkin" && method === "POST") {
            postCount++;
            return json({}, 503);
        }
        assert.fail(`Unexpected request ${url.href}`);
    });
    assert.equal((await run()).outcome, "failed");
    assert.equal((await run()).outcome, "failed");
    assert.equal(postCount, 1);
    assert.equal(requests.filter(({ method }) => method === "POST").length, 1);
});
