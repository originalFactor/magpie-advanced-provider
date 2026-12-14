import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderCheckin } from "../lib/provider-checkin.js";
const config = { id: "xingchi", baseURL: "https://panel.example/v1", key: "inference-secret", cred: "panel-refresh", models: { test: {} },
    headers: { cookie: "inference-cookie", "x-api-key": "stale-key", "user-agent": "custom-ua" },
    http1Only: true, rejectUnauthorized: false, checkin: { type: "preset", preset: "xingchi" } };
const envelope = (data, status = 200, extra = {}) => Response.json({ code: 0, data, ...extra }, { status });
const wheel = (tickets = 0, boxes = 0, extra = {}) => envelope({ enabled: true, available_tickets: tickets, available_blind_boxes: boxes, ...extra });
const done = () => envelope({ enabled: true, claimed_today: true, total_count: 5, next_claim_at: "2027-01-01T00:00:00Z" });
async function setup(t, respond, overrides = {}) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-xingchi-"));
    const original = globalThis.fetch, requests = [];
    globalThis.fetch = async (req, init) => {
        const path = new URL(req.url).pathname;
        assert.equal(new URL(req.url).origin, "https://panel.example");
        assert.equal(init.redirect, "error");
        assert.equal(init.protocol, "http1.1");
        assert.deepEqual(init.tls, { rejectUnauthorized: false });
        if (path.endsWith("/auth/refresh")) {
            assert.equal(req.headers.get("authorization"), null);
            return envelope({ access_token: "panel-jwt", refresh_token: "panel-refresh" });
        }
        requests.push(`${req.method} ${path}`);
        assert.equal(req.headers.get("authorization"), "Bearer panel-jwt");
        assert.equal(req.headers.get("x-api-key"), null);
        assert.equal(req.headers.get("cookie"), null);
        assert.equal(req.headers.get("user-agent"), "custom-ua");
        return respond(path, req.method, req, init);
    };
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    return { requests, run: createProviderCheckin({ ...config, stateDir, ...overrides }) };
}
test("Xingchi preset signs in, opens boxes before drawing, and opens newly won boxes", async (t) => {
    let tickets = 1, boxes = 1, opens = 0;
    const { requests, run } = await setup(t, (path, method) => {
        if (path.endsWith("/user/checkin"))
            return method === "GET"
                ? envelope({ enabled: true, claimed_today: false, amount: 2, next_claim_at: "2027-01-01T00:00:00Z" })
                : envelope({ amount: 2, status: { total_count: 6 } });
        if (path.endsWith("/lottery"))
            return wheel(tickets, boxes);
        if (path.endsWith("/blind-box"))
            return envelope({ enabled: true, available: boxes });
        if (path.endsWith("/open")) {
            boxes--;
            opens++;
            return envelope({ prize_kind: opens === 1 ? "balance" : "dedicated", prize_amount: 3, available: boxes });
        }
        if (path.endsWith("/draw")) {
            tickets--;
            boxes++;
            return envelope({ prize_kind: "blind_box", available_tickets: tickets, available_blind_boxes: boxes });
        }
        assert.fail(path);
    });
    assert.equal(requests.length, 0, "registration is lazy");
    const a = run(() => { throw new Error("must not read host auth"); }), b = run();
    assert.equal(a, b);
    assert.deepEqual(await a, { outcome: "claimed", credit: 5, streak: 6,
        message: "签到成功；抽奖 1 次；开盲盒 2 个；活动获得 3 额度；获得 3 专属额度", until: "2027-01-01T00:00:00.000Z" });
    assert.deepEqual(requests.filter((row) => row.startsWith("POST")), ["POST /api/v1/user/checkin", "POST /api/v1/lottery/blind-box/open",
        "POST /api/v1/lottery/draw", "POST /api/v1/lottery/blind-box/open"]);
});
test("already signed and disabled sign-in still allow lottery; disabled lottery has no action", async (t) => {
    let inactive = false;
    const { requests, run } = await setup(t, (path) => path.endsWith("/user/checkin")
        ? inactive ? envelope({ enabled: false }) : done() : envelope({ enabled: false }));
    assert.deepEqual(await run(), { outcome: "done", streak: 5, message: "今天已签到", until: "2027-01-01T00:00:00.000Z" });
    inactive = true;
    assert.deepEqual(await run(), { outcome: "inactive", message: "站点当前没有开启每日签到活动" });
    assert.equal(requests.filter((r) => r.startsWith("POST")).length, 0);
});
test("preset preserves deployment prefix and daily limits do not suppress available boxes", async (t) => {
    let boxes = 1;
    const { requests, run } = await setup(t, (path) => {
        assert.match(path, /^\/deploy\/api\/v1\//);
        if (path.endsWith("/user/checkin"))
            return done();
        if (path.endsWith("/lottery"))
            return wheel(5, boxes, { daily_limit: 2, draws_today: 2 });
        if (path.endsWith("/blind-box"))
            return envelope({ enabled: true, available: boxes });
        if (path.endsWith("/open")) {
            boxes--;
            return envelope({ prize_kind: "balance", prize_amount: 1 });
        }
        assert.fail("must not draw above daily limit");
    }, { baseURL: ["https://panel.example/deploy/v1/", "https://must-not-use.example/v1"] });
    assert.equal((await run()).credit, 1);
    assert.equal(requests.filter((r) => r.startsWith("POST")).length, 1);
});
test("expired credentials and business errors fail safely without falling back to API key", async (t) => {
    const cases = [envelope({}, 401), envelope({}, 200, { code: 1, message: "panel-jwt inference-secret" }),
        new Response("private panel-jwt", { status: 502 }), envelope({})];
    let current;
    const { requests, run } = await setup(t, () => current);
    for (current of cases) {
        const before = requests.length, result = await run();
        assert.equal(result.outcome, "failed");
        assert.doesNotMatch(JSON.stringify(result), /panel-jwt|inference-secret|private/);
        assert.equal(requests.length, before + 1, "first exchange consumes this run's refresh allowance; no account action or API-key fallback");
    }
});
test("check-in race ALREADY_CLAIMED succeeds while nonzero claim code cannot claim success", async (t) => {
    let reason = "CHECKIN_ALREADY_CLAIMED";
    const { run } = await setup(t, (path, method) => path.endsWith("/lottery") ? wheel()
        : method === "GET" ? envelope({ enabled: true, claimed_today: false })
            : envelope({}, 200, { code: 1, reason, message: "private panel-jwt" }));
    assert.equal((await run()).outcome, "done");
    reason = "OTHER";
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(result.message, /private|panel-jwt/);
});
test("only explicit LOTTERY_BUSY is retried; unknown POST failure never replays", async (t) => {
    let draws = 0, mode = "busy";
    const { requests, run } = await setup(t, (path) => {
        if (path.endsWith("/user/checkin"))
            return done();
        if (path.endsWith("/lottery"))
            return wheel(mode === "busy" && draws >= 3 ? 0 : 1);
        if (path.endsWith("/draw")) {
            draws++;
            if (mode === "network")
                throw new Error("private panel-jwt");
            return draws < 3 ? envelope({}, 409, { code: 1, reason: "LOTTERY_BUSY" }) : envelope({ prize_kind: "balance", prize_amount: "4" });
        }
        assert.fail(path);
    });
    assert.equal((await run()).credit, 4);
    assert.equal(draws, 3);
    mode = "network";
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.equal(draws, 4, "network failure only posted once");
    assert.doesNotMatch(result.message, /private|panel-jwt/);
    assert.equal(requests.filter((r) => r.endsWith("/draw")).length, 4);
});
test("partial lottery failure retains sign-in reward but does not defer retry", async (t) => {
    const { run } = await setup(t, (path, method) => {
        if (path.endsWith("/user/checkin"))
            return method === "GET"
                ? envelope({ enabled: true, claimed_today: false, next_claim_at: "2027-01-01T00:00:00Z" })
                : envelope({ amount: 2 });
        return envelope({}, 503, { code: 1, message: "private upstream body panel-jwt" });
    });
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.equal(result.credit, 2);
    assert.equal(result.until, undefined);
    assert.match(result.message, /签到成功/);
    assert.doesNotMatch(result.message, /private|panel-jwt/);
});
test("no-ticket races stop without replay; disabled boxes can fall through to a draw", async (t) => {
    const { requests, run } = await setup(t, (path) => {
        if (path.endsWith("/user/checkin"))
            return done();
        if (path.endsWith("/lottery"))
            return wheel(1, 1);
        if (path.endsWith("/blind-box"))
            return envelope({ enabled: false });
        if (path.endsWith("/draw"))
            return envelope({}, 409, { code: 1, reason: "LOTTERY_NO_TICKET" });
        assert.fail(path);
    });
    assert.equal((await run()).outcome, "done");
    assert.deepEqual(requests.filter((r) => r.startsWith("POST")), ["POST /api/v1/lottery/draw"]);
});
test("malformed lottery counts never trigger an action", async (t) => {
    const { requests, run } = await setup(t, (path) => path.endsWith("/user/checkin") ? done() : envelope({ enabled: true }));
    assert.equal((await run()).outcome, "failed");
    assert.equal(requests.filter((r) => r.startsWith("POST")).length, 0);
});
test("preset obeys shared cancellation and cannot continue after its deadline", async (t) => {
    let signal;
    const { requests, run } = await setup(t, (path, _, __, init) => {
        if (path.endsWith("/user/checkin"))
            return done();
        signal = init.signal;
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("private panel-jwt")), { once: true }));
    }, { checkin: { ...config.checkin, timeoutMs: 100 } });
    assert.match((await run()).message, /超时/);
    assert.equal(signal.aborted, true);
    assert.equal(requests.length, 2);
});
test("nondecrementing server counts are bounded to 20 successful lottery actions", async (t) => {
    const { requests, run } = await setup(t, (path) => path.endsWith("/user/checkin") ? done()
        : path.endsWith("/lottery") ? wheel(1000) : envelope({ prize_kind: "balance", prize_amount: 1 }));
    const result = await run();
    assert.equal(result.outcome, "failed");
    assert.equal(result.credit, 20);
    assert.match(result.message, /20 次活动动作上限/);
    assert.equal(result.until, undefined);
    assert.equal(requests.filter((r) => r.startsWith("POST")).length, 20);
});
