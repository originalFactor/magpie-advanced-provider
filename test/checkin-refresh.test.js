import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";
import { SessionStore } from "../lib/session-store.js";
const envelope = (data, status = 200) => Response.json({ code: 0, data }, { status });
const done = () => envelope({ enabled: true, claimed_today: true });
const wheel = () => envelope({ enabled: false });
async function setup(t, checkin = {}, responder) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-checkin-refresh-"));
    const { credential = "seed-refresh", ...checkinOptions } = checkin;
    const config = { id: "refresh-test", baseURL: "https://panel.example/deploy/v1", key: "inference-key", cred: credential, stateDir,
        headers: { cookie: "inference-cookie", "x-api-key": "inference-key", "user-agent": "test-ua" },
        checkin: { type: "preset", preset: "xingchi", ...checkinOptions } };
    const requests = [], original = globalThis.fetch;
    globalThis.fetch = async (req, init) => {
        assert.equal(new URL(req.url).origin, "https://panel.example");
        assert.match(new URL(req.url).pathname, /^\/deploy\/api\/v1\//);
        assert.equal(req.headers.get("cookie"), null);
        assert.equal(req.headers.get("x-api-key"), null);
        assert.equal(req.headers.get("user-agent"), "test-ua");
        assert.equal(init.redirect, "error");
        const path = new URL(req.url).pathname.split("/api/v1/")[1];
        const row = { path, method: req.method, token: req.headers.get("authorization"),
            body: req.method === "POST" ? await req.text() : "", signal: init.signal };
        requests.push(row);
        if (responder)
            return responder(row, requests);
        if (path === "auth/refresh") {
            assert.equal(row.token, null, "refresh uses no inference or stale access token");
            assert.equal(req.headers.get("content-type"), "application/json");
            return envelope({ access_token: "new-access", refresh_token: "rotated-refresh" });
        }
        assert.equal(row.token, "Bearer new-access");
        return path === "user/checkin" ? done() : wheel();
    };
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    return { config, requests, run: createProviderCheckin(config), stateDir };
}
async function records(stateDir) {
    const directory = join(stateDir, "checkin");
    return (await readdir(directory)).filter((name) => name.endsWith(".json")).map((name) => join(directory, name));
}
test("credential refresh token obtains access without Authorization and persists rotated session across new hooks", async (t) => {
    const { run, requests, config, stateDir } = await setup(t);
    assert.equal(requests.length, 0);
    assert.equal((await run()).outcome, "done");
    assert.deepEqual(requests.map((r) => r.path), ["auth/refresh", "user/checkin", "lottery"]);
    assert.deepEqual(JSON.parse(requests[0].body), { refresh_token: "seed-refresh" });
    assert.equal(config.cred, "seed-refresh", "account credential stays unchanged");
    assert.equal(config.checkin.refreshToken, undefined);
    const [path] = await records(stateDir);
    const record = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(record.value, { accessToken: "new-access", refreshToken: "rotated-refresh" });
    if (process.platform !== "win32")
        assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await createProviderCheckin(config)()).outcome, "done");
    assert.equal(requests.filter((r) => r.path === "auth/refresh").length, 1, "saved access token reused after recreation");
});
test("preset uses trimmed credential and ignores the legacy independent refreshToken field", async (t) => {
    const { run, requests, config } = await setup(t, { credential: "  credential-refresh  ", refreshToken: "ignored-legacy-refresh" });
    assert.equal((await run()).outcome, "done");
    assert.deepEqual(JSON.parse(requests[0].body), { refresh_token: "credential-refresh" });
    assert.equal(config.cred, "  credential-refresh  ");
    assert.equal(config.checkin.refreshToken, "ignored-legacy-refresh", "legacy draft stays unchanged but is never used by the preset");
});
test("expired saved access refreshes with rotated refresh token and replays 401 only once", async (t) => {
    let expires = false, refreshes = 0;
    const { run, config, requests } = await setup(t, {}, (row) => {
        if (row.path === "auth/refresh") {
            refreshes++;
            assert.deepEqual(JSON.parse(row.body), { refresh_token: refreshes === 1 ? "seed-refresh" : "rotated-refresh" });
            assert.equal(row.token, null);
            return envelope({ access_token: `access-${refreshes}`, refresh_token: refreshes === 1 ? "rotated-refresh" : "latest-refresh" });
        }
        if (expires && row.token === "Bearer access-1")
            return envelope({}, 401);
        return row.path === "user/checkin" ? done() : wheel();
    });
    assert.equal((await run()).outcome, "done");
    expires = true;
    assert.equal((await createProviderCheckin(config)()).outcome, "done");
    assert.equal(refreshes, 2);
    assert.equal(requests.filter((r) => r.path === "user/checkin").length, 3);
});
test("explicit POST 401 can refresh and retry once; permissions rejection never refreshes", async (t) => {
    let claims = 0, force401 = false, forbidden = false;
    const { run, requests, config } = await setup(t, {}, (row) => {
        if (row.path === "auth/refresh")
            return envelope({ access_token: `new-access-${requests.length}` });
        if (forbidden)
            return envelope({}, 403);
        if (row.path === "user/checkin" && row.method === "GET")
            return envelope({ enabled: true, claimed_today: false });
        if (row.path === "user/checkin") {
            if (force401) {
                force401 = false;
                return envelope({}, 401);
            }
            claims++;
            return envelope({ amount: 2 });
        }
        return wheel();
    });
    assert.equal((await run()).outcome, "claimed");
    force401 = true;
    assert.equal((await createProviderCheckin(config)()).outcome, "claimed");
    assert.equal(claims, 2);
    assert.equal(requests.filter((r) => r.path === "auth/refresh").length, 2);
    forbidden = true;
    assert.equal((await createProviderCheckin(config)()).outcome, "failed");
    assert.equal(requests.filter((r) => r.path === "auth/refresh").length, 2);
});
test("refresh failures, malformed responses and repeated 401 fail safely with no loop", async (t) => {
    let response;
    const { run, requests } = await setup(t, {}, (row) => row.path === "auth/refresh" ? response.clone() : envelope({}, 401));
    for (response of [envelope({}, 401), envelope({ access_token: "" }), envelope({ access_token: "new-access", refresh_token: "" }),
        envelope({ access_token: 4 }), new Response("private seed-refresh", { status: 502 }), envelope({ access_token: "new-access" })]) {
        const before = requests.length;
        const result = await run();
        assert.equal(result.outcome, "failed");
        assert.doesNotMatch(JSON.stringify(result), /private|seed-refresh|new-access|inference-key/);
        assert.ok(requests.length - before <= 3);
        assert.equal(requests.slice(before).filter((r) => r.path === "auth/refresh").length, 1);
    }
});
test("refresh token may remain unchanged when server does not rotate it", async (t) => {
    const { run, stateDir } = await setup(t, {}, (row) => row.path === "auth/refresh" ? envelope({ access_token: "new-access" })
        : row.path === "user/checkin" ? done() : wheel());
    assert.equal((await run()).outcome, "done");
    const record = JSON.parse(await readFile((await records(stateDir))[0], "utf8"));
    assert.equal(record.value.refreshToken, "seed-refresh");
});
test("concurrent independently created hooks share rotation lock and saved credentials", async (t) => {
    const { run, config, requests } = await setup(t);
    const results = await Promise.all([run(), createProviderCheckin(config)()]);
    assert.deepEqual(results.map((r) => r.outcome), ["done", "done"]);
    assert.equal(requests.filter((r) => r.path === "auth/refresh").length, 1);
});
test("changed configured seeds or provider IDs never reuse another saved account session", async (t) => {
    const { run, config, requests } = await setup(t);
    await run();
    await createProviderCheckin({ ...config, cred: "another-refresh" })();
    await createProviderCheckin({ ...config, id: "another-provider" })();
    assert.equal((await createProviderCheckin({ ...config, cred: "new-account-refresh" })()).outcome, "done");
    assert.equal(requests.at(-1).token, "Bearer new-access", "changed refresh seed gets its own session");
    assert.deepEqual(requests.filter((r) => r.path === "auth/refresh").map((r) => JSON.parse(r.body).refresh_token), ["seed-refresh", "another-refresh", "seed-refresh", "new-account-refresh"]);
});
test("network errors after side-effecting POST do not trigger refresh or replay", async (t) => {
    const { run, requests } = await setup(t, {}, (row) => {
        if (row.method === "POST" && row.path === "user/checkin")
            throw new Error("private seed-refresh");
        if (row.path === "auth/refresh")
            return envelope({ access_token: "new-access" });
        return envelope({ enabled: true, claimed_today: false });
    });
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(result.message, /private|seed-refresh/);
    assert.deepEqual(requests.map((r) => r.method + " " + r.path), ["POST auth/refresh", "GET user/checkin", "POST user/checkin"]);
});
test("shared timeout aborts refresh and cannot proceed to account actions", async (t) => {
    const { run, requests } = await setup(t, { timeoutMs: 100 }, (row) => new Promise((_, reject) => {
        row.signal.addEventListener("abort", () => reject(new Error("private seed-refresh")), { once: true });
    }));
    assert.match((await run()).message, /超时/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, "auth/refresh");
    assert.equal(requests[0].signal.aborted, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
});
test("corrupted session fails closed rather than spending the configured refresh token again", async (t) => {
    const { run, config, stateDir, requests } = await setup(t);
    await run();
    await writeFile((await records(stateDir))[0], "invalid json");
    const before = requests.length;
    assert.equal((await createProviderCheckin(config)()).outcome, "failed");
    assert.equal(requests.length, before);
});
test("failed rotation persistence stops before check-in and never exposes new tokens", async (t) => {
    const original = SessionStore.prototype.put;
    const { run, requests } = await setup(t);
    SessionStore.prototype.put = async () => { throw new Error("private new-access rotated-refresh"); };
    t.after(() => { SessionStore.prototype.put = original; });
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(JSON.stringify(result), /private|new-access|rotated-refresh/);
    assert.deepEqual(requests.map((r) => r.path), ["auth/refresh"]);
});
