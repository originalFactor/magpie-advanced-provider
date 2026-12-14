import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";
import { providerSettings } from "../lib/provider-config.js";
const cookie = "user_session=github-session; logged_in=yes";
const base = { id: "agentrouter", baseURL: "https://agentrouter.org/v1", key: "inference-key", cred: cookie, models: { test: {} },
    checkin: { type: "preset", preset: "agentrouter" } };
const json = (data, headers = {}, status = 200) => Response.json({ success: true, data }, { status, headers });
async function setup(t, respond) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-agentrouter-checkin-"));
    const original = globalThis.fetch, requests = [];
    globalThis.fetch = async (request, init) => {
        const url = new URL(request.url);
        requests.push({ url, headers: request.headers, init });
        return respond(url, request.headers, init);
    };
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    return { requests, run: createProviderCheckin({ ...base, stateDir }) };
}
function oauthRoutes(checkedIn = true, id = 42) {
    const state = "oauth-state";
    return (url, headers, init) => {
        if (url.pathname === "/api/status") {
            assert.equal(headers.get("cookie"), null);
            return json({ github_oauth: true, github_client_id: "agentrouter-app" });
        }
        if (url.pathname === "/api/oauth/state") {
            assert.equal(url.searchParams.get("mode"), "login");
            assert.equal(headers.get("cookie"), null);
            return json(state, { "set-cookie": "session=state-cookie; HttpOnly" });
        }
        if (url.origin === "https://github.com") {
            assert.equal(url.pathname, "/login/oauth/authorize");
            assert.equal(headers.get("cookie"), cookie);
            assert.equal(init.redirect, "manual");
            assert.equal(headers.get("authorization"), null);
            return new Response(null, { status: 302, headers: { location: `https://agentrouter.org/oauth/github?code=one-time-code&state=${state}` } });
        }
        if (url.pathname === "/api/oauth/github") {
            assert.equal(url.searchParams.get("code"), "one-time-code");
            assert.equal(url.searchParams.get("state"), state);
            assert.equal(url.searchParams.get("mode"), "login");
            assert.equal(headers.get("cookie"), "session=state-cookie");
            assert.equal(headers.get("authorization"), null);
            assert.equal(init.redirect, "error");
            return json({ id, checked_in: checkedIn });
        }
        assert.fail(`Unexpected request ${url.href}`);
    };
}
test("AgentRouter signs in through bounded GitHub OAuth and confirms the reward marker", async (t) => {
    const { requests, run } = await setup(t, oauthRoutes());
    assert.deepEqual(await run(), { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" });
    assert.deepEqual(requests.map(({ url }) => url.pathname), ["/api/status", "/api/oauth/state", "/login/oauth/authorize", "/api/oauth/github"]);
    assert.ok(requests.every(({ url }) => url.protocol === "https:"));
});
-test("AgentRouter does not match account IDs and rejects ambiguous reward", async (t) => {
    const withoutIdMatch = await setup(t, oauthRoutes(true, 99));
    assert.equal((await withoutIdMatch.run()).outcome, "claimed");
    const unknown = await setup(t, (url, _headers, init) => {
        if (url.pathname === "/api/status")
            return json({ github_oauth: true, github_client_id: "agentrouter-app" });
        if (url.pathname === "/api/oauth/state")
            return json("oauth-state", { "set-cookie": "session=state-cookie" });
        if (url.origin === "https://github.com")
            return new Response(null, { status: 302,
                headers: { location: "https://agentrouter.org/oauth/github?code=one-time-code&state=oauth-state" } });
        assert.equal(init.redirect, "error");
        return json({ id: 42 });
    });
    assert.equal((await unknown.run()).outcome, "failed");
});
test("AgentRouter cookie and preset configuration fail closed", async (t) => {
    assert.throws(() => providerSettings({ ...base, checkin: { ...base.checkin, credentials: [cookie, cookie] } }, base.id), /API key.*cred/);
    assert.doesNotThrow(() => providerSettings(base, base.id));
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-agentrouter-invalid-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    let calls = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => { calls++; throw new Error("unexpected network"); };
    t.after(() => { globalThis.fetch = original; });
    const noCookie = createProviderCheckin({ ...base, stateDir, cred: "session=site-cookie" });
    assert.equal((await noCookie()).outcome, "ineligible");
    assert.equal(calls, 0);
});
