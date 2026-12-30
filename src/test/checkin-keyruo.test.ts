import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { executePreset } from "../lib/checkin/executor.ts";
import type { CheckinContext } from "../lib/checkin/types.ts";
import { presets } from "../lib/checkin/registry.ts";

const keyruo = await presets.get("keyruo").load();

async function setup(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-keyruo-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const config = { stateDir, id: "keyruo", checkin: { type: "preset", preset: "keyruo" } as const };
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
    return executePreset(keyruo, config, ctx, []);
  }
  return { history, requests, responses, run };
}

const peer = { username: "@keyruobot", botId: "9043183295" };
const refresh = "https://keyruo.com/api/v1/auth/refresh", redeem = "https://keyruo.com/api/v1/redeem";

test("Keyruo redeems variable points from raw or inline code and only sends website headers on redemption", async t => {
  const { history, requests, responses, run } = await setup(t);
  responses.push(Response.json({ code: 0, data: { access_token: "access" } }));
  for (const [points, token, prefix, suffix] of [
    [300, "0123456789abcdef0123456789abcdef", "\n", ""],
    [7, "abcdefabcdefabcdefabcdefabcdefab", "\n`", "`"],
    [1250, "01234567890123456789012345678901", " `", "`"],
  ] as const) {
    responses.push(Response.json({ code: 0, data: { type: "balance", value: 0.3 } }));
    const result = await run(`签到成功！+${points} 积分（连续 4 天）

你的 ${points} 积分兑换码：${prefix}${token}${suffix}

登录 keyruo.com → 打开「兑换」页输入，或直接点下面按钮。请尽快使用。`);
    assert.deepEqual(history.at(-1), ["POST", redeem, "Bearer access", null, { code: token }]);
    assert.equal(result.outcome, "claimed");
    assert.equal(result.credit, 0.3);
  }
  const [auth, action] = requests;
  assert.equal(auth.headers.has("x-user-ui-request"), false);
  assert.equal(action.headers.get("x-user-ui-request"), "1");
  assert.equal(action.headers.get("content-type"), "application/json");
  assert.equal(action.headers.get("origin"), "https://keyruo.com");
  assert.equal(action.headers.get("referer"), "https://keyruo.com/redeem");
});

test("Keyruo exchanges a fresh reply and rotates on a cached 401 without another bot command", async t => {
  const { history, responses, run } = await setup(t);
  responses.push(Response.json({ code: 0, data: { access_token: "first", refresh_token: "rotated" } }),
    Response.json({ code: 0, data: { type: "balance", value: 0.75, new_balance: 50 } }),
    Response.json({}, { status: 401 }), Response.json({ code: 0, data: { access_token: "second" } }),
    Response.json({ code: 0, data: { type: "concurrency", value: 5 } }));
  assert.deepEqual(await run("签到成功\n兑换码：`ABCD-EFg2-1234`\nhttps://keyruo.com/redeem"),
    { outcome: "claimed", message: "Keyruo 签到并兑换成功", credit: 0.75 });
  assert.deepEqual(await run("兑换码：\nqWER1234-5678"), { outcome: "claimed", message: "Keyruo 签到并兑换成功" });
  assert.deepEqual(history, [
    ["POST", refresh, null, null, { refresh_token: "seed" }], [peer, "/checkin"], [peer, 42],
    ["POST", redeem, "Bearer first", null, { code: "ABCD-EFg2-1234" }], [peer, "/checkin"], [peer, 42],
    ["POST", redeem, "Bearer first", null, { code: "qWER1234-5678" }],
    ["POST", refresh, null, null, { refresh_token: "rotated" }],
    ["POST", redeem, "Bearer second", null, { code: "qWER1234-5678" }],
  ]);
});

test("Keyruo stops before sending on refresh failure; already signed, ambiguous and invalid replies do not redeem", async t => {
  const { history, responses, run } = await setup(t);
  responses.push(Response.json({ code: 1, message: "private" }), Response.json({ code: 0, data: { access_token: "first" } }));
  assert.equal((await run("unused")).outcome, "failed");
  assert.deepEqual(history, [["POST", refresh, null, null, { refresh_token: "seed" }]]);
  assert.equal((await run("今天已经签到啦")).outcome, "done");
  for (const text of ["兑换码：CODE-12345\n兑换码：CODE-98765", "请访问 https://keyruo.com/redeem?code=CODE-12345", "签到失败",
    "你的 50 积分兑换码：\n`0123456789abcdef0123456789abcde`",
    "你的 80 积分兑换码：\n`0123456789abcdef0123456789abcdef0`",
    "你的 99 积分兑换码：\n`0123456789abcdef0123456789abcdef`\n`abcdefabcdefabcdefabcdefabcdefab`",
    "你的 10 积分兑换码：\n生成失败\n0123456789abcdef0123456789abcdef",
  ]) {
    assert.equal((await run(text)).outcome, "failed");
  }
  assert.equal(history.some(row => Array.isArray(row) && row[1] === redeem), false);
});

test("Keyruo never replays an uncertain redemption or prints the code or panel response", async t => {
  const { history, responses, run } = await setup(t);
  responses.push(Response.json({ code: 0, data: { access_token: "first" } }));
  for (const response of [new Error("private"), Response.json({ code: 17, message: "private", data: { type: "balance" } }),
    Response.json({ code: 0, data: {} }), Response.json({}, { status: 403 })]) {
    history.length = 0;
    responses.push(response);
    const result = await run("兑换码: SECRET-5678");
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(JSON.stringify(result), /SECRET|private/);
    assert.deepEqual(history.filter(row => Array.isArray(row) && row[1] === redeem),
      [["POST", redeem, "Bearer first", null, { code: "SECRET-5678" }]]);
  }
});
