import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { executePreset } from "../lib/checkin/executor.ts";
import type { CheckinContext } from "../lib/checkin/types.ts";
import { presets } from "../lib/checkin/registry.ts";

const iosai = await presets.get("iosai").load();

async function setup(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-iosai-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const config = { stateDir, id: "iosai", checkin: { type: "preset", preset: "iosai" } as const };
  const history: unknown[] = [];
  const requests: Request[] = [];
  const responses: (Response | Error)[] = [];
  const baseURL = "https://inference.example/v1";
  async function run(text: string) {
    const ctx: CheckinContext = {
      id: config.id, baseURL, baseURLs: [baseURL], protocol: "responses", key: "key", keys: ["key"],
      headers: new Headers({ authorization: "Bearer key", cookie: "private" }), credential: " seed ", refreshToken: "ignored",
      provider: undefined, signal: new AbortController().signal, queryBalance: async () => 0,
      telegram: {
        async sendMessage(peer, command) {
          history.push([peer, command]);
          return { id: 42, text: command, out: true, buttons: [] };
        },
        async waitForReply(peer, id) {
          history.push([peer, id]);
          return { id: 43, text, out: false, buttons: [] };
        },
        async getMessages() { assert.fail("must not read historical codes"); },
        async clickButton() { assert.fail("unexpected callback"); },
      },
      async fetch(input, init) {
        const request = new Request(input, init);
        requests.push(request);
        history.push([request.method, request.url, request.headers.get("authorization"), request.headers.get("cookie"), await request.json()]);
        const response = responses.shift();
        if (!response || response instanceof Error) throw response;
        return response;
      },
    };
    return executePreset(iosai, config, ctx, []);
  }
  return { history, requests, responses, run };
}

const peer = { username: "@iosiosai_bot", botId: "9206466789" };
const refresh = "https://api.duduplus.cv/api/v1/auth/refresh", redeem = "https://api.duduplus.cv/api/v1/redeem";
const code = "46013b376fd6947e918c9e7a24e7f63b";
const reply = (token = code) => `✅ 签到成功 +100 积分（连续 2 天）\n当前累计积分：300\n🎁 兑换码（面值 100）：${token}`;

test("iOSAI redeems the bot's check-in reply and only sends website headers on redemption", async t => {
  const { history, requests, responses, run } = await setup(t);
  responses.push(Response.json({ code: 0, data: { access_token: "access" } }));
  for (const [text, expected] of [
    [reply(), code],
    [reply(`\`${code}\``), code],
    ["兑换码：iosai_reward-2026", "iosai_reward-2026"],
    [`兑换码：\n${code}`, code],
    ["兑换码：\nqwer1234", "qwer1234"],
  ] as const) {
    responses.push(Response.json({ code: 0, data: { type: "balance", value: 0.5 } }));
    const result = await run(text);
    assert.deepEqual(history.at(-1), ["POST", redeem, "Bearer access", null, { code: expected }]);
    assert.deepEqual(result, { outcome: "claimed", message: "iOSAI 签到并兑换成功", credit: 0.5 });
  }
  responses.push(Response.json({ code: 0, data: { type: "concurrency", value: 5 } }));
  assert.deepEqual(await run(`签到成功\n兑换码：${code}`), { outcome: "claimed", message: "iOSAI 签到并兑换成功" });
  const [auth, action] = requests;
  assert.equal(auth.headers.has("x-user-ui-request"), false);
  assert.equal(action.headers.get("x-user-ui-request"), "1");
  assert.equal(action.headers.get("content-type"), "application/json");
  assert.equal(action.headers.get("origin"), "https://api.duduplus.cv");
  assert.equal(action.headers.get("referer"), "https://api.duduplus.cv/redeem");
});

test("iOSAI exchanges a fresh reply and rotates on a cached 401 without another bot command", async t => {
  const { history, responses, run } = await setup(t);
  responses.push(Response.json({ code: 0, data: { access_token: "first", refresh_token: "rotated" } }),
    Response.json({ code: 0, data: { type: "balance", value: 0.75, new_balance: 50 } }),
    Response.json({ code: 401, message: "Invalid token" }, { status: 401 }), Response.json({ code: 0, data: { access_token: "second" } }),
    Response.json({ code: 0, data: { type: "concurrency", value: 5 } }));
  assert.deepEqual(await run(reply()), { outcome: "claimed", message: "iOSAI 签到并兑换成功", credit: 0.75 });
  assert.deepEqual(await run("兑换码：\nqWER1234-5678"), { outcome: "claimed", message: "iOSAI 签到并兑换成功" });
  assert.deepEqual(history, [
    ["POST", refresh, null, null, { refresh_token: "seed" }], [peer, "/checkin"], [peer, 42],
    ["POST", redeem, "Bearer first", null, { code }], [peer, "/checkin"], [peer, 42],
    ["POST", redeem, "Bearer first", null, { code: "qWER1234-5678" }],
    ["POST", refresh, null, null, { refresh_token: "rotated" }],
    ["POST", redeem, "Bearer second", null, { code: "qWER1234-5678" }],
  ]);
});

test("iOSAI stops before sending on refresh failure; already signed, ambiguous and invalid replies do not redeem", async t => {
  const { history, responses, run } = await setup(t);
  responses.push(Response.json({ code: 401, message: "invalid refresh token" }, { status: 401 }), Response.json({ code: 0, data: { access_token: "first" } }));
  assert.equal((await run("unused")).outcome, "failed");
  assert.deepEqual(history, [["POST", refresh, null, null, { refresh_token: "seed" }]]);
  assert.equal((await run("今天已经签到啦")).outcome, "done");
  for (const text of [
    `兑换码：${code}\n兑换码：0123456789abcdef0123456789abcdef`,
    `请访问 https://api.duduplus.cv/redeem?code=${code}`,
    "签到失败",
    "兑换码：A",
    "签到成功 +100 积分\n🎁 兑换码（面值 100）：46013b376fd6947e918c9e7a24e7f63",
    "签到成功 +100 积分\n🎁 兑换码（面值 100）：46013b376fd6947e918c9e7a24e7f63g",
    "兑换码：ABC DEF",
  ]) assert.equal((await run(text)).outcome, "failed");
  assert.equal(history.some(row => Array.isArray(row) && row[1] === redeem), false);
});

test("iOSAI never replays an uncertain redemption or prints the code or panel response", async t => {
  const { history, responses, run } = await setup(t);
  responses.push(Response.json({ code: 0, data: { access_token: "first" } }));
  for (const response of [new Error("private"), Response.json({ code: 409, message: "private", reason: "REDEEM_CODE_USED" }, { status: 409 }),
    Response.json({ code: 0, data: {} }), Response.json({ code: 403, message: "private" }, { status: 403 })]) {
    history.length = 0;
    responses.push(response);
    const result = await run("兑换码: SECRET-5678-90AB");
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(JSON.stringify(result), /SECRET-5678-90AB|private/);
    assert.deepEqual(history.filter(row => Array.isArray(row) && row[1] === redeem),
      [["POST", redeem, "Bearer first", null, { code: "SECRET-5678-90AB" }]]);
  }
});
