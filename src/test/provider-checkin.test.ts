import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import plugin, { Provider02, runtimeHooks as providerSlot, activateRuntime, retireRuntime } from "./runtime-fixture.ts";
import { providerAccounts, providerSettings } from "../lib/provider-config.ts";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import { TelegramSessions } from "../lib/telegram/session.ts";
import type { UpstreamInit } from "../lib/upstream-fallback.ts";
import { configurations, prepareRuntime } from "../lib/provider-runtime.ts";
import { presets } from "../lib/checkin/registry.ts";

const base = { id: "checkin", baseURL: "https://checkin.example/v1", key: "configured-key", cred: "configured-cred", models: { test: {} } };
const client = { client: { auth: { set: async () => {} } } };
const code = <T extends number | string | null = number>(source: string, timeoutMs?: T) =>
  ({ type: "code" as const, source, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

const telegramAccounts = { apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef", accounts: ["personal", "work"] };
const binding = { apiId: telegramAccounts.apiId, apiHash: telegramAccounts.apiHash, id: "personal" };

async function telegramState(t: TestContext) {
  const previous = process.env.XDG_STATE_HOME;
  const home = await mkdtemp(join(tmpdir(), "magpie-script-telegram-"));
  process.env.XDG_STATE_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
}

async function temporaryModule(t: TestContext, content: string) {
  const dir = await mkdtemp(join(tmpdir(), "magpie-checkin-")), path = join(dir, "checkin.mjs");
  await writeFile(path, content);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path;
}

function mockFetch(t: TestContext, fn: (req: Request, init: UpstreamInit) => Promise<Response>) {
  const original = globalThis.fetch;
  globalThis.fetch = fn;
  t.after(() => { globalThis.fetch = original; });
}

test("checkin is disabled by default or false, including inherited opt-out", async () => {
  for (const checkin of [undefined, false]) {
    const hooks = prepareRuntime({ defaultTemplate: { checkin: code('return { outcome: "claimed" };') }, providers: { checkin: { ...base, checkin } } });
    assert.equal((await hooks.checkin("checkin", "key-1")).outcome, "inactive");
  }
  const hooks = prepareRuntime({ providers: { checkin: base } });
  assert.equal((await hooks.checkin("checkin", "key-1")).outcome, "inactive");
});

test("configuration rejects malformed checkin before registration without executing code", async () => {
  const invalid = [null, true, "return {}", 0, [], {}, { type: "other", source: "x" }, { type: "code" },
    { type: "module", source: " " }, { type: "code", source: 1 },
    ...[undefined, "", " \n\t", 1, null, {}].map((source) => ({ type: "upload", source })),
    ...["https://example.com/checkin.js", "http://example.com/checkin.js", "data:text/javascript,export default()=>{}", "file:///tmp/checkin.mjs", "node:fs"].map((source) => ({ type: "module", source })),
    ...[0, 99, -1, 100.5, "100", null, Infinity].map((timeoutMs) => code("return {};", timeoutMs)),
    ...[null, [], "x", { "X-Test": 1 }, { Authorization: "Bearer x" }, { cookie: "session=x" }, { "proxy-authorization": "Basic x" }]
      .map((headers) => ({ ...code("return {};"), headers }))];
  for (const checkin of invalid) {
    assert.throws(() => providerSettings({ ...base, checkin }, base.id), /checkin/);
    await assert.rejects(plugin(client, { providers: { checkin: { ...base, checkin } } }), /checkin/);
  }
  for (const source of ["./checkin.mjs", "C:/trusted/checkin.js", "C:\\trusted\\checkin.js", "/trusted/checkin.mjs"])
    assert.doesNotThrow(() => providerSettings({ ...base, checkin: { type: "module", source } }, base.id));
  assert.doesNotThrow(() => providerSettings({ ...base, checkin: {
    ...code("return {};"), headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "x-test": "ok" },
  } }, base.id));
  const hooks = prepareRuntime({ providers: { checkin: { ...base, checkin: code("syntax deliberately invalid {") } } });
  assert.equal((await hooks.checkin("checkin", "key-1")).outcome, "failed");
  const policy = providerSettings({ ...base, checkin: code("return {};"), advancedAutoCheckin: true, checkinCron: "* * * * *" }, base.id).transportOptions.providers.checkin;
  for (const field of ["checkin", "advancedAutoCheckin", "checkinCron"]) assert.ok(!Object.hasOwn(policy, field));
});

async function clockFixture(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-checkin-clock-"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 0, 5, 12, 5, 30) });
  const timers = t.mock.method(globalThis, "setTimeout");
  const requests: string[] = [];
  mockFetch(t, async (request) => {
    requests.push(await request.text());
    return new Response();
  });
  t.after(async () => {
    timers.mock.restore();
    await rm(stateDir, { recursive: true, force: true });
  });
  const global = { stateDir, balance: false as const, baseURL: base.baseURL, models: base.models, checkinCron: "* * * * *",
    checkin: code('await ctx.fetch("/checkin", { method: "POST", body: ctx.id + ":" + ctx.credential }); return { outcome: "claimed" };', 1000) };
  return { global, requests, timers };
}

test("one activated runtime schedules all eligible accounts regardless of the removed advanced flag", async (t) => {
  const { global, requests, timers } = await clockFixture(t);
  const options = { defaultTemplate: global, templates: { native: { advancedAutoCheckin: false } }, providers: {
    off: { enabled: false },
    scheduled: { key: [{ key: "one", cred: "first" }, { key: "two" }, { id: "pool", keys: [{ key: "three", cred: "member" }, "four"], cred: "pool" }] },
    legacy: { key: "old", checkin: { credential: "migrated" } },
    native: { templates: ["native"], key: { key: "manual", cred: "native" } },
    missing: { key: "no-cred" }, disabled: { key: { key: "unused", cred: "unused" }, checkin: false },
  } };
  const advanced = await Provider02(client, options);
  assert.equal(timers.mock.callCount(), 0);
  assert.equal(typeof advanced.auth.loader, "function");
  assert.equal(typeof advanced.auth.usage, "function");
  assert.ok(!Object.hasOwn(advanced.auth, "checkin"));
  assert.deepEqual(await plugin(client, options), {});
  for (const index of [2, 4, 5]) assert.ok(!Object.hasOwn((await providerSlot(index, client, options)).auth, "checkin"));
  const native = await providerSlot(3, client, options);
  assert.ok(!Object.hasOwn(native.auth, "checkin"));
  assert.equal(timers.mock.callCount(), 0, "creating host hooks must not activate scheduling");
  activateRuntime(options);
  t.after(() => retireRuntime(options));
  assert.equal(timers.mock.callCount(), 1);
  assert.deepEqual(requests, []);
  let round = Promise.withResolvers<void>(), completed = 0;
  t.mock.method(console, "info", () => { if (++completed % 4 === 0) round.resolve(); });
  for (const delay of [0, 30000]) {
    round = Promise.withResolvers<void>();
    timers.mock.resetCalls();
    t.mock.timers.tick(delay);
    await round.promise;
    assert.deepEqual(requests.splice(0).sort(), ["legacy:migrated", "native:native", "scheduled:first", "scheduled:pool"]);
    assert.deepEqual(timers.mock.calls.map(({ arguments: args }) => args[1]).filter((ms) => ms >= 30000), [delay ? 60000 : 30000]);
  }
  await retireRuntime(options);
  timers.mock.resetCalls();
  t.mock.timers.tick(60000);
  assert.equal(timers.mock.callCount(), 0);
  assert.deepEqual(requests, []);
});

test("manual and scheduled check-in results persist across runtime restart until the next check-in", async t => {
  const stateDir = await mkdtemp(join(tmpdir(), "magpie-checkin-persist-"));
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 0, 5, 12, 5, 30) });
  t.after(async () => { await rm(stateDir, { recursive: true, force: true }); });
  const options = (source: string) => ({
    defaultTemplate: { stateDir, baseURL: base.baseURL, models: base.models, checkinCron: "* * * * *" },
    providers: { checkin: { key: { key: "fixture-key", cred: "fixture-cred" }, checkin: code(source) } },
  });
  const manual = prepareRuntime(options('return { outcome: "done", message: "手动签到成功", credit: 3 };'));
  const manualResult = await manual.checkin("checkin", "key-1");
  assert.deepEqual(manualResult, { outcome: "done", message: "手动签到成功", credit: 3 });
  await manual.retire();
  const afterManual = prepareRuntime(options('return { outcome: "claimed", message: "定时签到成功", streak: 2 };'));
  t.after(() => afterManual.retire());
  assert.deepEqual((await afterManual.overview())[0].checkin.result, manualResult);
  await afterManual.retire();

  const scheduled = prepareRuntime(options('return { outcome: "claimed", message: "定时签到成功", streak: 2 };'));
  t.after(() => scheduled.retire());
  const completed = Promise.withResolvers<void>();
  t.mock.method(console, "info", () => completed.resolve());
  scheduled.activate();
  t.mock.timers.tick(0);
  await completed.promise;
  await scheduled.retire();
  const afterScheduled = prepareRuntime(options('return { outcome: "failed", message: "下次签到失败" };'));
  t.after(() => afterScheduled.retire());
  assert.deepEqual((await afterScheduled.overview())[0].checkin.result, { outcome: "claimed", message: "定时签到成功", streak: 2 });
  await afterScheduled.retire();
  t.mock.timers.setTime(new Date(2026, 0, 5, 12, 6, 30).getTime());
  const expired = prepareRuntime(options('return { outcome: "failed", message: "下次签到失败" };'));
  t.after(() => expired.retire());
  assert.equal((await expired.overview())[0].checkin.result, undefined);
  await expired.retire();
});

test("Cron 签到结果写入概览缓存并按供应商隔离", async t => {
  const { global } = await clockFixture(t);
  const options = { defaultTemplate: { ...global, checkin: code('return { outcome: "done", message: "今天已签到" };') },
    providers: { scheduled: { key: { key: "fixture", cred: "fixture-cred" } },
      other: { checkin: code('return { outcome: "claimed", message: "积分已领取" };'), key: { key: "other", cred: "other-cred" } } } };
  const runtime = activateRuntime(options);
  t.after(() => retireRuntime(options));
  const completed = Promise.withResolvers<void>();
  let reports = 0;
  t.mock.method(console, "info", () => { if (++reports === 2) completed.resolve(); });
  t.mock.timers.tick(0);
  await completed.promise;
  const overview = await runtime.overview();
  assert.deepEqual(overview.find(({ providerId }) => providerId === "scheduled")?.checkin.result,
    { outcome: "done", message: "今天已签到" });
  assert.deepEqual(overview.find(({ providerId }) => providerId === "other")?.checkin.result,
    { outcome: "claimed", message: "积分已领取" });
});

test("an activated runtime schedules the pool's Telegram binding, not a member's credential", async t => {
  await telegramState(t);
  const { global, requests } = await clockFixture(t);
  const completed = Promise.withResolvers<void>();
  let reports = 0;
  for (const level of ["info", "warn"] as const) t.mock.method(console, level, () => { if (++reports === 2) completed.resolve(); });
  const options = { telegramAccounts, defaultTemplate: { ...global, checkin: code(`
    await ctx.fetch("/checkin", { method: "POST", body: ctx.key + ":" + Object.hasOwn(ctx, "telegram") });
    return { outcome: "done" };
  `) }, providers: { scheduled: { key: [
    { id: "bound", keys: [{ key: "first", cred: "unmatched" }], cred: " personal " },
    { id: "legacy", keys: [{ key: "second", cred: "work" }], cred: "unmatched" },
  ] } } };
  activateRuntime(options);
  t.after(() => retireRuntime(options));
  t.mock.timers.tick(0);
  await completed.promise;
  assert.deepEqual(requests.sort(), ["first:true", "second:false"]);
});

test("empty, disabled, ineligible or invalid configurations leave no scheduler or state", async (t) => {
  const { global, requests, timers } = await clockFixture(t);
  const eligible = { key: { key: "fixture", cred: "fixture-cred" } };
  for (const options of [{ defaultTemplate: global, providers: {} }, { templates: { unused: { ...global, ...eligible } } },
    { defaultTemplate: global, providers: { off: { ...eligible, enabled: false, checkinCron: null } } },
    { defaultTemplate: global, providers: { noCred: { key: "unused", enabled: false }, missing: { key: "unused" }, off: { ...eligible, checkin: false } } },
    { defaultTemplate: { ...global, checkin: undefined }, providers: { absent: eligible } }]) {
    activateRuntime(options);
    t.after(() => retireRuntime(options));
  }
  assert.throws(() => activateRuntime({ defaultTemplate: global, providers: { first: eligible, invalid: { ...eligible, summary: { provider: "missing" } } } }), /summary.provider/);
  assert.equal(timers.mock.callCount(), 0);
  assert.deepEqual(await readdir(global.stateDir), []);
  assert.deepEqual(requests, []);
});

test("presets and independent credentials validate without executing code", async () => {
  for (const checkin of [{ type: "preset" }, { type: "preset", preset: "unknown", credential: "panel-jwt" },
    { type: "preset", preset: "xingchi", credential: " " },
    { ...code("return {};"), refreshToken: 1 }, { type: "preset", preset: "xingchi", credential: "" },
    { ...code("return {};"), credential: {} }, { ...code("return {};"), credential: null },
    { ...code("return {};"), credentials: [] }, { ...code("return {};"), credentials: ["valid", " "] },
    { ...code("return {};"), credentials: "not-an-array" }])
    assert.throws(() => providerSettings({ ...base, checkin }, base.id), /checkin/);
  for (const checkin of [{ type: "preset", preset: "xingchi" }, { type: "preset", preset: "omniai" }, { type: "preset", preset: "chatflowsai" },
    { type: "preset", preset: "zenshi" }, { type: "preset", preset: "apikey-casa" },
    { type: "preset", preset: "agentrouter-account" }, { ...code("return {};") },
    { type: "module", source: "./unused.mjs" }])
    assert.doesNotThrow(() => providerSettings({ ...base, checkin }, base.id));
  assert.doesNotThrow(() => providerSettings({ ...base, cred: undefined, checkin: { type: "preset", preset: "xingchi" } }, base.id));
  const unconfigured = prepareRuntime({ providers: { checkin: { ...base, cred: undefined, checkin: { type: "preset", preset: "xingchi" } } } });
  assert.equal((await unconfigured.checkin("checkin", "key-1")).outcome, "ineligible");
  assert.doesNotThrow(() => prepareRuntime({ providers: { checkin: { ...base, key: { key: "configured-key", cred: "configured-cred" }, checkin: { type: "preset", preset: "xingchi" } } } }));
});


test("legacy check-in credentials migrate to matching API key accounts", async () => {
  const options = { providers: { checkin: { ...base, key: [
    { id: "first", key: "key-one" },
    { id: "second", key: "key-two" },
  ], checkin: { ...code('return { outcome: "done", credit: ctx.credential === "legacy-one" ? 1 : 2 };'),
    credentials: ["legacy-one", "legacy-two"] } } } };
  const [configured] = configurations(options);
  const accounts = providerAccounts(configured, configured.id);
  const { checkin } = configured;
  assert.ok(checkin);
  assert.deepEqual(accounts.map(({ config }) => [config.cred, Object.hasOwn(checkin, "credential"), Object.hasOwn(checkin, "credentials")]), [
    ["legacy-one", false, false], ["legacy-two", false, false],
  ]);
  const hooks = prepareRuntime(options);
  assert.deepEqual(await hooks.checkin("checkin", "first"), { outcome: "done", credit: 1 });
  assert.deepEqual(await hooks.checkin("checkin", "second"), { outcome: "done", credit: 2 });
  assert.deepEqual(options.providers.checkin.checkin.credentials, ["legacy-one", "legacy-two"], "migration does not mutate caller config");
  const shared = configurations({ providers: { checkin: { ...base, key: ["key-a", "key-b"],
    checkin: { ...code("return { outcome: \\\"done\\\" };"), credential: "legacy-shared" } } } });
  assert.deepEqual(providerAccounts(shared[0], shared[0].id).map(({ config }) => config.cred), ["legacy-shared", "legacy-shared"]);
  const precedence = configurations({ providers: { checkin: { ...base, key: [
    { key: "key-one", cred: "new-cred" }, { key: "key-two" },
  ], checkin: { type: "code", source: "return { outcome: \\\"done\\\" };", credentials: ["old-one", "old-two"] } } } });
  assert.deepEqual(providerAccounts(precedence[0], precedence[0].id).map(({ config }) => config.cred), ["new-cred", "old-two"]);
  assert.throws(() => configurations({ providers: { checkin: { ...base,
    checkin: { ...code("return { outcome: \\\"done\\\" };"), credentials: ["one", "two"] } } } }), /数量必须为 1 或与 API key/);
});
 test("each API key account gets an independent check-in with its bound cred", async () => {
  const options = { providers: { checkin: { ...base, key: [
    { id: "first", key: "key-one", cred: "cred-one" },
    { id: "second", key: "key-two", cred: "cred-two" },
  ], checkin: code('return { outcome: "done", credit: ctx.credential === "cred-one" ? 1 : 2, message: ctx.id };') } } };
  const hooks = prepareRuntime(options);
  assert.deepEqual(await hooks.checkin("checkin", "first"), { outcome: "done", credit: 1, message: "checkin" });
  assert.deepEqual(await hooks.checkin("checkin", "second"), { outcome: "done", credit: 2, message: "checkin" });
});

test("all custom script forms get only the four frozen methods, preserving cred and lazy session access", async t => {
  await telegramState(t);
  const reads = t.mock.method(TelegramSessions.prototype, "read");
  const source = `
    if (ctx.credential !== " personal " || "telegramAccounts" in ctx || "apiHash" in ctx) throw new Error("wrong context");
    if (!Object.isFrozen(ctx.telegram) || Reflect.ownKeys(ctx.telegram).sort().join() !== "clickButton,getMessages,sendMessage,waitForReply") throw new Error("bad capabilities");
    return { outcome: "done", credit: 2, message: ctx.credential + ":${binding.apiHash}", extra: ctx.telegram };
  `;
  const module = `export default async ctx => { ${source} }`;
  const path = await temporaryModule(t, module);
  for (const checkin of [code(source), { type: "module", source: path }, { type: "upload", source: module }]) {
    const options = { telegramAccounts, providers: { checkin: { ...base, checkin, key: { key: base.key, cred: " personal " } } } };
    const hooks = prepareRuntime(options);
    assert.deepEqual(await hooks.checkin("checkin", "key-1"), { outcome: "done", credit: 2, message: "[REDACTED]:[REDACTED]" });
  }
  assert.equal(reads.mock.callCount(), 0);
});

test("manual binding requires a trimmed exact ID, ignores pool members, and keeps Xingchi independent", async t => {
  await telegramState(t);

  const checkin = code('return { outcome: "done", credit: Object.hasOwn(ctx, "telegram") ? 1 : 0 };');
  const hooks = prepareRuntime({ telegramAccounts, providers: { checkin: { ...base, checkin, key: [
    { id: "pool", keys: [{ key: "a", cred: "unmatched" }, "b"], cred: " work " },
    { id: "other", keys: [{ key: "c", cred: "personal" }], cred: "legacy" },
    { id: "case", key: "d", cred: "Personal" },
  ] } } });
  for (const key of ["a", "b", "c", "d"]) {
    const keyId = key === "a" || key === "b" ? "pool" : key === "c" ? "other" : "case";
    const result = await hooks.checkin("checkin", keyId);
    assert.deepEqual(result, { outcome: "done", credit: key === "a" || key === "b" ? 1 : 0 });
  }
  const legacy = prepareRuntime({ providers: { checkin: { ...base, checkin, cred: "personal" } } });
  assert.deepEqual(await legacy.checkin("checkin", "key-1"), { outcome: "done", credit: 0 });
  const xingchi = await presets.get("xingchi").load();
  t.mock.method(xingchi, "run", async ctx => ({ outcome: "done", credit: Object.hasOwn(ctx, "telegram") ? 1 : 0 }));
  const panel = prepareRuntime({ telegramAccounts, providers: { checkin: { ...base, cred: "personal", checkin: { type: "preset", preset: "xingchi" } } } });
  assert.deepEqual(await panel.checkin("checkin", "key-1"), { outcome: "done", credit: 0 });
});

test("Keyruo uses only the selected pool Telegram account, never its web credential or a pool member", async t => {
  await telegramState(t);
  const seen: string[] = [];
  t.mock.method(TelegramSessions.prototype, "read", async (account: typeof binding) => { seen.push(account.id); return null; });
  mockFetch(t, async req => {
    assert.deepEqual(await req.json(), { refresh_token: "personal" });
    return Response.json({ code: 0, data: { access_token: "access" } });
  });
  for (const telegramAccount of [undefined, "missing", "work"]) {
    const key = { keys: [{ key: "inference", telegramAccount: "personal" }], cred: "personal", telegramAccount };
    const hooks = prepareRuntime({ telegramAccounts, providers: { checkin: { ...base, key,
      checkin: { type: "preset", preset: "keyruo" } } } });
    const result = await hooks.checkin("checkin", "key-1");
    if (telegramAccount === "work") assert.match(result.message, /重新扫码登录/);
    else assert.equal(result.outcome, "ineligible");
  }
  assert.deepEqual(seen, ["work"]);
});

test("Telegram failures are fixed messages; even a rejected saved session is redacted from script results", async t => {
  await telegramState(t);
  const config = { ...base, cred: binding.id };
  const checkin = code(`
    try { await ctx.telegram.getMessages("@test_bot"); }
    catch (e) { e.message = "private details"; throw e; }
  `);
  const retry = { outcome: "failed", message: "请在 Telegram Accounts 重新扫码登录" };
  const run = createProviderCheckin({ ...config, checkin }, binding);
  assert.deepEqual(await run(), retry);
  const session = "not-a-valid-synthetic-session";
  await new TelegramSessions().save(binding, { session, userId: "1234" });
  assert.deepEqual(await run(), retry);
  const imported = "invalid-imported-session";
  const report = prepareRuntime({
    telegramAccounts: { ...telegramAccounts, sessions: { personal: { session: imported, userId: "1234" } } },
    providers: { checkin: { ...config, checkin: code(`
      try { await ctx.telegram.getMessages("@test_bot"); }
      catch { return { outcome: "failed", message: "${imported}:${binding.apiHash}", session: "${imported}" }; }
    `) } },
  });
  assert.deepEqual(await report.checkin("checkin", "key-1"), { outcome: "failed", message: "[REDACTED]:[REDACTED]" });
});

test("a bound script locks only its account, including idle time, and timeout releases a stalled owner", async t => {
  await telegramState(t);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  mockFetch(t, async () => { started.resolve(); await release.promise; return new Response(); });
  const held = createProviderCheckin({ ...base, checkin: code('await ctx.fetch("/hold"); return { outcome: "claimed" };') }, binding);
  const first = held();
  assert.equal(held(), first);
  await started.promise;
  const done = code('return { outcome: "done" };', 1000);
  const same = createProviderCheckin({ ...base, checkin: { ...done, timeoutMs: 100 } }, binding);
  const other = createProviderCheckin({ ...base, checkin: done }, { ...binding, id: "work" });
  assert.deepEqual(await other(), { outcome: "done" });
  assert.match((await same()).message, /超时/);
  release.resolve();
  assert.deepEqual(await first, { outcome: "claimed" });
  const stalled = createProviderCheckin({ ...base, checkin: code("await Promise.withResolvers().promise;", 100) }, binding);
  assert.match((await stalled()).message, /超时/);
  assert.deepEqual(await createProviderCheckin({ ...base, checkin: done }, binding)(), { outcome: "done" });
});

test("credential reaches custom code independently and is redacted including Bearer form", async () => {
  const result = await createProviderCheckin({ ...base, cred: " Bearer secret-panel-jwt ", checkin: {
    ...code(`
    if (ctx.key !== "configured-key" || ctx.credential !== " Bearer secret-panel-jwt " || ctx.refreshToken !== "secret-refresh") throw new Error("wrong credential");
    return { outcome: "done", message: ctx.credential + " secret-panel-jwt " + ctx.refreshToken };
  `), refreshToken: "secret-refresh" } })();
  assert.equal(result.outcome, "done");
  assert.doesNotMatch(result.message, /secret-panel-jwt|secret-refresh/);
  const options = { defaultTemplate: { checkin: code('return { outcome: "done", message: ctx.id + ":" + ctx.credential.length };') },
    providers: { a: { ...base, id: "a", key: { key: "configured-key", cred: "aaa" } }, b: { ...base, id: "b", key: { key: "configured-key", cred: "bb" } } } };
  const runtime = prepareRuntime(options);
  assert.equal((await runtime.checkin("a", "key-1")).message, "a:3");
  assert.equal((await runtime.checkin("b", "key-1")).message, "b:2");
});

test("check-in balance queries reuse custom configuration and isolate the current account or pool", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init: UpstreamInit = {}) => {
    const url = new URL(String(input));
    assert.equal(url.href, "https://checkin.example/v1/wallet");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("x-custom"), "kept");
    assert.equal(headers.get("cookie"), null);
    assert.equal(init.protocol, "http1.1");
    assert.deepEqual(init.tls, { rejectUnauthorized: false });
    assert.equal(init.redirect, "error");
    const authorization = headers.get("authorization")!;
    calls.push(authorization);
    return Response.json({ balance: authorization === "Bearer wallet-one" ? 3 : 7 });
  });
  const runtime = prepareRuntime({ providers: { checkin: { ...base,
    key: [{ id: "one", key: "model-one", balance_key: "wallet-one", cred: "checkin-one" },
      { id: "pool", keys: ["model-two", "model-three"], balance_key: "wallet-pool", cred: "checkin-pool" }],
    headers: { "x-custom": "kept" }, http1Only: true, rejectUnauthorized: false,
    balance: code('return (await (await ctx.fetch("wallet")).json()).balance;'),
    checkin: code('const before = await ctx.queryBalance(); const after = await ctx.queryBalance(); return { outcome: "done", message: before + ":" + after };'),
  } } });
  t.after(() => runtime.retire());
  assert.deepEqual(calls, [], "balance is queried only when the script requests it");
  assert.deepEqual(await runtime.checkin("checkin", "one"), { outcome: "done", message: "3:3" });
  assert.deepEqual(await runtime.checkin("checkin", "pool"), { outcome: "done", message: "7:7" });
  assert.deepEqual(calls, ["Bearer wallet-one", "Bearer wallet-one", "Bearer wallet-pool", "Bearer wallet-pool"]);
});

test("check-in balance queries reject unavailable or incomplete results and redact balance credentials", async () => {
  const checkin = code('try { await ctx.queryBalance(); return { outcome: "done" }; } catch (error) { return { outcome: "failed", message: error.message }; }');
  for (const balance of [false, code("return 1;")]) {
    const result = await createProviderCheckin({ ...base, balance, checkin })();
    assert.equal(result.outcome, "failed");
    assert.match(result.message!, /未配置可用的余额查询/);
  }
  const config = { ...base, checkin, key: { keys: [
    { key: "model-one", balance_key: "wallet-one" }, { key: "model-two", balance_key: "wallet-secret" },
  ] }, balance: code('if (ctx.key === "wallet-secret") throw new Error(ctx.key); return 3;') };
  const partial = await createProviderCheckin(config)();
  assert.equal(partial.outcome, "failed");
  assert.match(partial.message!, /部分成功/);
  const failed = await createProviderCheckin({ ...config, key: { key: "model", balance_key: "wallet-secret" } })();
  assert.equal(failed.outcome, "failed");
  assert.doesNotMatch(failed.message!, /wallet-secret/);
});

test("check-in balance queries share the check-in deadline and cancel outstanding balance requests", async t => {
  let requestSignal: AbortSignal;
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init: RequestInit) => {
    requestSignal = init.signal!;
    return new Promise<Response>((_resolve, reject) => {
      requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
    });
  });
  const result = await createProviderCheckin({ ...base, key: { key: "model", balance_key: "wallet" },
    balance: code('await ctx.fetch("wallet"); return 3;'),
    checkin: code('await ctx.queryBalance(); return { outcome: "done" };', 100),
  })();
  assert.equal(result.outcome, "failed");
  assert.match(result.message!, /超时/);
  assert.equal(requestSignal!.aborted, true);
});

test("inline code awaits fetch with configured credentials, never host saved auth", async (t) => {
  let requests = 0;
  mockFetch(t, async (req, init) => {
    requests++;
    assert.equal(req.url, "https://checkin.example/v1/daily");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.get("authorization"), "Bearer configured-key");
    assert.equal(req.headers.get("x-api-key"), null);
    assert.equal(req.headers.get("x-extra"), null);
    assert.equal(init.redirect, "error");
    assert.equal(init.protocol, "http1.1");
    assert.deepEqual(init.tls, { rejectUnauthorized: false });
    assert.equal(init.signal.aborted, false);
    return Response.json({ credit: 2.5 });
  });
  const hooks = prepareRuntime({ providers: { checkin: { ...base, baseURL: [base.baseURL, "https://backup.example/v1"],
    key: { keys: [" configured-key ", "another-key", "configured-key"], cred: "configured-cred" }, http1Only: true, rejectUnauthorized: false,
    headers: { "x-extra": "custom-header", "x-api-key": "stale-key" }, checkin: code(`
      if (ctx.id !== "checkin" || ctx.key !== "configured-key" || ctx.keys.join(",") !== "configured-key,another-key") throw new Error("bad credentials");
      if (ctx.baseURL !== "https://checkin.example/v1" || ctx.baseURLs.length !== 2 || ctx.protocol !== "responses") throw new Error("bad base");
      if (ctx.provider.name !== "Host provider") throw new Error("bad provider");
      if ("stateDir" in ctx || "redact" in ctx || "withSession" in ctx || "secrets" in ctx) throw new Error("preset-only capabilities exposed");
      ctx.provider.name = "changed locally";
      const response = await ctx.fetch("daily", { method: "POST", headers: ctx.headers, redirect: "manual" }, true);
      return { outcome: "claimed", credit: (await response.json()).credit, streak: 3, message: "OK", extra: ctx.key };
    `) } } });
  assert.equal(requests, 0);
  const provider = { name: "Host provider" };
  assert.deepEqual(await hooks.checkin("checkin", "key-1", provider),
    { outcome: "claimed", credit: 2.5, streak: 3, message: "OK" });
  assert.equal(provider.name, "Host provider");
  assert.equal(requests, 1, "no automatic per-key replay or backup attempts");
});

test("fetch helper rejects cancelled requests before transport and adds no implicit auth", async (t) => {
  let requests = 0;
  mockFetch(t, async req => {
    requests++;
    assert.equal(req.url, "https://public.example/checkin");
    assert.equal(req.headers.get("authorization"), null);
    return Response.json({});
  });
  const fn = createProviderCheckin({ ...base, checkin: code(`
    const abort = new AbortController(); abort.abort();
    try {
      await ctx.fetch(new Request("https://public.example/checkin", { signal: abort.signal }));
      return { outcome: "failed" };
    } catch {}
    await ctx.fetch("https://public.example/checkin");
    return { outcome: "done" };
  `) });
  assert.deepEqual(await fn(), { outcome: "done" });
  assert.equal(requests, 1);
});

test("wafer check-ins ignore configured headers and preserve explicit request headers and account auth", async (t) => {
  const requests: Headers[] = [];
  mockFetch(t, async (req) => {
    requests.push(req.headers);
    return Response.json({});
  });
  const hooks = prepareRuntime({
    defaultTemplate: {
      headers: { "x-fixed": "global", "user-agent": "fixed-global" },
      checkin: { headers: { "x-checkin-layer": "global", "user-agent": "checkin-global" } },
    },
    templates: {
      base: {
        headers: { "x-fixed": "template" },
        checkin: { headers: { "x-checkin-layer": "template" } },
      },
    },
    providers: {
      checkin: {
        ...base,
        templates: ["base"],
        headers: { "x-fixed": "provider" },
        checkin: {
          ...code(`
            if (ctx.headers.get("authorization") !== "Bearer configured-key") throw new Error("missing ctx auth");
            await ctx.fetch("daily");
            await ctx.fetch("daily", { headers: { "user-agent": "request-agent", "x-request": "request" } });
            await ctx.fetch("daily", { headers: ctx.headers });
            return { outcome: "done" };
          `),
          headers: { "User-Agent": "checkin-provider", "x-checkin-layer": "provider" },
        },
      },
    },
  });
  assert.deepEqual(await hooks.checkin("checkin", "key-1"), { outcome: "done" });
  assert.equal(requests.length, 3);
  for (const headers of requests) {
    assert.equal(headers.get("x-fixed"), null);
    assert.equal(headers.get("x-checkin-layer"), null);
  }
  assert.notEqual(requests[0].get("user-agent"), "checkin-provider");
  assert.equal(requests[0].get("authorization"), null);
  assert.equal(requests[1].get("user-agent"), "request-agent");
  assert.equal(requests[1].get("x-request"), "request");
  assert.notEqual(requests[2].get("user-agent"), "checkin-provider");
  assert.equal(requests[2].get("authorization"), "Bearer configured-key");
});

test("check-in fetch preserves binary Request bodies and native response readers", async t => {
  const bytes = new Uint8Array([0, 255, 128, 10]);
  mockFetch(t, async req => {
    assert.deepEqual(new Uint8Array(await req.arrayBuffer()), bytes);
    return new Response(bytes, { status: 201, headers: { "content-type": "application/octet-stream" } });
  });
  const result = await createProviderCheckin({ ...base, checkin: code(`
    for (const fromRequest of [false, true]) {
      const init = { method: "POST", body: new Uint8Array([0, 255, 128, 10]) };
      const response = fromRequest
        ? await ctx.fetch(new Request("https://public.example/binary", init))
        : await ctx.fetch("https://public.example/binary", init);
      if (!(response instanceof Response) || response.status !== 201 || response.bodyUsed) throw new Error("bad response");
      if (response.url !== "https://public.example/binary") throw new Error("missing URL");
      const blob = await response.clone().blob();
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (blob.type !== "application/octet-stream" || blob.size !== 4 || bytes.join() !== "0,255,128,10" || !response.bodyUsed) {
        throw new Error("binary response changed");
      }
    }
    return { outcome: "done" };
  `) })();
  assert.deepEqual(result, { outcome: "done" });
});

test("check-in fetch preserves multipart boundaries and binary form fields", async t => {
  mockFetch(t, async req => {
    const form = await req.formData();
    assert.equal(form.get("account"), "panel-user");
    const file = form.get("file") as File;
    assert.equal(file.name, "payload.bin");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), new Uint8Array([0, 255, 128]));
    return Response.json({ outcome: "done" });
  });
  const result = await createProviderCheckin({ ...base, checkin: code(`
    const body = new FormData();
    body.set("account", "panel-user");
    body.set("file", new Blob([new Uint8Array([0, 255, 128])]), "payload.bin");
    return await (await ctx.fetch("/upload", { method: "POST", body })).json();
  `) })();
  assert.deepEqual(result, { outcome: "done" });
});

test("wafer keeps same-origin check-in cookies separate between accounts and executions", async t => {
  mockFetch(t, async req => {
    const url = new URL(req.url);
    if (url.pathname === "/session") {
      assert.equal(req.headers.get("cookie"), null);
      return new Response(null, { headers: { "set-cookie": "session=" + url.searchParams.get("account") + "; Path=/; Secure" } });
    }
    assert.equal(req.headers.get("cookie"), "session=" + url.searchParams.get("account"));
    return new Response();
  });
  const checkin = code(`
    await ctx.fetch("/session?account=" + ctx.credential);
    await ctx.fetch("/daily?account=" + ctx.credential);
    return { outcome: "done" };
  `);
  const a = createProviderCheckin({ ...base, cred: "account-a", checkin });
  const b = createProviderCheckin({ ...base, cred: "account-b", checkin });
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await Promise.all([a(), b()]), [{ outcome: "done" }, { outcome: "done" }]);
  }
});

test("local modules load lazily, support relative paths, and reuse their function", async (t) => {
  const path = await temporaryModule(t, `let count = 0; export default async (ctx) => ({ outcome: "claimed", credit: ++count, message: ctx.id });`);
  const hooks = prepareRuntime({ providers: { checkin: { ...base, checkin: { type: "module", source: path } } } });
  assert.deepEqual(await hooks.checkin("checkin", "key-1"), { outcome: "claimed", credit: 1, message: "checkin" });
  assert.deepEqual(await hooks.checkin("checkin", "key-1"), { outcome: "claimed", credit: 2, message: "checkin" });
  const relative = createProviderCheckin({ ...base, checkin: { type: "module", source: "./test/fixtures/checkin.mjs" } });
  assert.deepEqual(await relative(), { outcome: "done", message: "checkin" });
});

test("uploaded ES modules execute lazily with builtin and absolute imports and reuse their function", async (t) => {
  const dependency = await temporaryModule(t, 'export const label = "签到成功";');
  t.after(() => { delete globalThis.__checkinUploadLoads; });
  globalThis.__checkinUploadLoads = 0;
  let requests = 0;
  mockFetch(t, async (req, init) => {
    requests++;
    assert.equal(req.url, "https://checkin.example/v1/daily");
    assert.equal(req.headers.get("authorization"), "Bearer configured-key");
    assert.equal(init.redirect, "error");
    return Response.json({ credit: 2.5 });
  });
  const checkin = { type: "upload", refreshToken: "refresh-secret", source: `
    import { basename } from "node:path";
    import { label } from ${JSON.stringify(pathToFileURL(dependency).href)};
    globalThis.__checkinUploadLoads++;
    let count = 0;
    export default async function(ctx) {
      if (ctx.provider.name !== "Host provider" || ctx.keys.length !== 1 || ctx.signal.aborted) throw new Error("bad context");
      ctx.provider.name = "changed locally";
      const response = await ctx.fetch("daily", { method: "POST", headers: ctx.headers });
      return { outcome: "claimed", credit: (await response.json()).credit, streak: ++count,
        message: label + ":" + basename(ctx.id) + ":" + ctx.key + ":" + ctx.credential + ":" + ctx.refreshToken, extra: ctx.key };
    }
  ` };
  const settings = providerSettings({ ...base, checkin }, base.id);
  assert.ok(settings.config.checkin && settings.config.checkin.type === "upload");
  assert.equal(settings.config.checkin.source, checkin.source);
  assert.equal(settings.transportOptions.providers.checkin.checkin, undefined);
  const hooks = prepareRuntime({ providers: { checkin: { ...base, key: { key: "configured-key", cred: "panel-secret" }, checkin } } });
  assert.equal(globalThis.__checkinUploadLoads, 0);
  assert.equal(requests, 0);
  const provider = { name: "Host provider" };
  for (const streak of [1, 2]) assert.deepEqual(await hooks.checkin("checkin", "key-1", provider),
    { outcome: "claimed", credit: 2.5, streak, message: "签到成功:checkin:[REDACTED]:[REDACTED]:[REDACTED]" });
  assert.equal(provider.name, "Host provider");
  assert.equal(globalThis.__checkinUploadLoads, 1);
  assert.equal(requests, 2);
});

test("uploaded module syntax, exports, imports and execution errors fail lazily without leaking secrets", async () => {
  for (const source of [
    'export default async function(ctx) { configured-key private-syntax',
    'export const privateName = "configured-key private-no-default";',
    'export default "configured-key private-not-function";',
    'import "./private-configured-key.mjs"; export default async () => ({ outcome: "done" });',
    'throw new Error("configured-key private-top-level"); export default async () => ({});',
    'export default async (ctx) => { throw new Error(ctx.key + ctx.credential + ctx.refreshToken + " private-body"); };',
  ]) {
    const checkin = { type: "upload", source, refreshToken: "refresh-secret" };
    assert.doesNotThrow(() => providerSettings({ ...base, checkin }, base.id));
    const hooks = prepareRuntime({ providers: { checkin: { ...base, key: { key: "configured-key", cred: "panel-secret" }, checkin } } });
    for (let i = 0; i < 2; i++) {
      const result = await hooks.checkin("checkin", "key-1");
      assert.deepEqual(result, { outcome: "failed", message: "签到执行失败，请检查签到代码或上游服务" });
      assert.doesNotMatch(JSON.stringify(result), /configured-key|panel-secret|refresh-secret|private-|Error|data:|base64/);
    }
  }
});

test("uploaded modules collapse concurrent calls and isolate cached module state between provider instances", async () => {
  const script = { type: "upload", source: `
    let count = 0, firstKey;
    export default async (ctx) => {
      firstKey ??= ctx.key;
      if (firstKey !== ctx.key) throw new Error("shared provider state");
      ctx.keys.push("mutated");
      await new Promise(resolve => setTimeout(resolve, 10));
      return { outcome: "done", credit: ++count, message: ctx.id + ":" + ctx.keys.length + ":" + ctx.credential };
    }
  ` };
  const options = { defaultTemplate: { checkin: script }, providers: {
    a: { ...base, id: "a", key: { key: "configured-key", cred: "a-secret" } },
    b: { ...base, id: "b", key: { key: "b-key", cred: "b-secret" } },
  } };
  const runtime = prepareRuntime(options);
  const first = runtime.checkin("a", "key-1"), overlapping = runtime.checkin("a", "key-1"), other = runtime.checkin("b", "key-1");
  assert.deepEqual(await overlapping, await first);
  assert.deepEqual(await Promise.all([first, other]), [
    { outcome: "done", credit: 1, message: "a:2:[REDACTED]" },
    { outcome: "done", credit: 1, message: "b:2:[REDACTED]" },
  ]);
  assert.deepEqual(await runtime.checkin("a", "key-1"), { outcome: "done", credit: 2, message: "a:2:[REDACTED]" });
  assert.deepEqual(await runtime.checkin("a", "key-1"), { outcome: "done", credit: 3, message: "a:2:[REDACTED]" });
});

test("module and inline failures never expose paths, stacks, thrown text or bodies", async (t) => {
  const bad = await temporaryModule(t, 'throw new Error("configured-key private-module-error");');
  const noDefault = await temporaryModule(t, 'export const checkin = () => ({});');
  for (const checkin of [{ type: "module", source: bad }, { type: "module", source: noDefault },
    { type: "module", source: join(tmpdir(), "private-nonexistent-checkin.mjs") }, code('throw new Error("configured-key private-body");'), code("return {")] as const) {
    const result = await createProviderCheckin({ ...base, checkin })();
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(JSON.stringify(result), /configured-key|private-|Error:|\.mjs|SyntaxError/);
  }
});

test("all checkin outcomes are accepted; results are validated, filtered and redacted", async () => {
  for (const outcome of ["claimed", "done", "ineligible", "inactive", "captcha", "failed"])
    assert.deepEqual(await createProviderCheckin({ ...base, checkin: code(`return { outcome: ${JSON.stringify(outcome)} };`) })(), { outcome });
  for (const source of ['return undefined;', 'return null;', 'return "claimed";', 'return {};', 'return { outcome: "unknown", message: ctx.key };']) {
    const result = await createProviderCheckin({ ...base, checkin: code(source) })();
    assert.equal(result.outcome, "failed"); assert.doesNotMatch(result.message, /configured-key/);
  }
  const result = await createProviderCheckin({ ...base, headers: { cookie: "private-cookie" }, checkin: {
    ...code(`
      return { outcome: "done", message: ctx.key + " private-cookie private-checkin-header", credit: NaN, streak: -1, until: "2027-01-01T00:00:00Z", token: ctx.key };
    `),
    headers: { "x-secret": "private-checkin-header" },
  } })();
  assert.deepEqual(result, { outcome: "done", message: "[REDACTED] [REDACTED] [REDACTED]", until: "2027-01-01T00:00:00.000Z" });
});

test("checkin deadlines cover noncooperative async code and abort helper fetch", async (t) => {
  const stalled = createProviderCheckin({ ...base, checkin: code("await new Promise(() => {});", 100) });
  assert.match((await stalled()).message, /超时/);
  let requestSignal: AbortSignal;
  mockFetch(t, async (_, init) => {
    requestSignal = init.signal;
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("private-body")), { once: true }));
  });
  const fetching = createProviderCheckin({ ...base, checkin: code('await ctx.fetch("daily"); return { outcome: "claimed" };', 100) });
  const result = await fetching();
  assert.equal(result.outcome, "failed"); assert.match(result.message, /超时/);
  assert.equal(requestSignal.aborted, true);
});

test("concurrent checkin calls share one execution; later calls run again", async () => {
  const fn = createProviderCheckin({ ...base, checkin: code('await new Promise(resolve => setTimeout(resolve, 10)); return { outcome: "claimed" };') });
  const a = fn(), b = fn();
  assert.equal(a, b);
  assert.deepEqual(await a, { outcome: "claimed" });
  const c = fn(); assert.notEqual(c, a); await c;
});


test("templates and providers isolate scripts, credentials and mutable context", async () => {
  const script = code('ctx.keys.push("mutated"); return { outcome: "done", message: ctx.id + ":" + ctx.keys.length };');
  const options = { defaultTemplate: { checkin: script }, providers: { a: { ...base, id: "a" }, b: { ...base, id: "b", key: "b-secret" } } };
  const runtime = prepareRuntime(options);
  assert.deepEqual(await runtime.checkin("a", "key-1"), { outcome: "done", message: "a:2" });
  assert.deepEqual(await runtime.checkin("b", "key-1"), { outcome: "done", message: "b:2" });
  assert.deepEqual(await runtime.checkin("a", "key-1"), { outcome: "done", message: "a:2" });
});
