import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { configurations, prepareRuntime, type ProviderOptions } from "../lib/provider-runtime.ts";
import { accountModels } from "../lib/provider-plugin.ts";
import { providerAccounts, type ModelConfig } from "../lib/provider-config.ts";
import { CONTEXT_WINDOW_PROMPT, DEFAULT_POST_COMPACTION_INPUT } from "../lib/compaction-prompts.ts";
import { balancePresets } from "../lib/balance/registry.ts";
import { presets } from "../lib/checkin/registry.ts";
import { runInNewContext } from "node:vm";
import { loadPage as pageDom } from "./page-dom.ts";
import { dispatchSync } from "./page-shim.ts";
import { decryptTransfer, encryptTransfer } from "../page/editor/transfer-crypto.ts";
import "../page/checkin-cron.ts";
import "../../page/telegram-config.js";

// Match the page service's script order: runtime metadata precedes logic initialization.
globalThis.BalancePresets = Array.from(balancePresets.values(), preset => preset.metadata);
globalThis.CheckinPresets = Array.from(presets.values(), preset => preset.metadata);
await import(new URL("../page/logic.ts", import.meta.url).href);

function pageScript(name: string) {
  return stripTypeScriptTypes(readFileSync(new URL(`../page/${name}.ts`, import.meta.url), "utf8"));
}

const L = globalThis.AutocompactLogic;
const base = { baseURL: "https://example.test/v1", key: "k" };

type TestOptions = ProviderOptions & { providers: Record<string, PageObject> };

// 只准备配置，不启动服务、发现请求或签到调度。
async function serverAccepts(options: TestOptions) {
  try { prepareRuntime(options); return true; }
  catch { return false; }
}

const wrap = (provider: PageObject, extra: Pick<ProviderOptions, "defaultTemplate" | "telegramAccounts" | "templates"> = {}): TestOptions => ({ providers: { main: provider }, ...extra });

test("页面校验与服务端接受/拒绝结果一致", async () => {
  const cases = [
    wrap({ ...base }),
    wrap({ ...base, protocol: "chat", models: ["m"], maxMessages: 40, enablePack: false }),
    wrap({ ...base, protocol: "anthropic", enableSearch: true }),
    ...["responses", "chat", "anthropic"].map((protocol) => wrap({ ...base, protocol, enableImageReadTool: true })),
    wrap({ ...base, enableImageReadTool: "false" }),
    wrap({ ...base, baseURL: ["https://a.test/v1", "https://b.test/v1"], key: ["k1", "k2"] }),
    wrap({ ...base, key: ["k1", { key: "k2", cred: "cred2" }, { id: "pool1", name: "Pool 1", keys: ["k3", { key: "k4", cred: "cred4" }] }] }),
    wrap({ ...base, models: { coder: { id: "x", limit: { context: 1000, output: 100 } } } }),
    wrap({ ...base, summary: { timeoutMs: 100, maxTokens: 0, model: "m" } }),
    wrap({ ...base, contextWindowPrompt: "窗口 {n}" }),
    wrap({ ...base, balance: true }),
    wrap({ ...base, balance: false }),
    wrap({ ...base, retry: { maxRetries: 2, initialDelayMs: 500, maxDelayMs: 30000, pool: { sameKeyRetries: 1, switchKeyRetries: 2 } } }),
    wrap({ ...base, retry: { maxRetries: 20, initialDelayMs: 0, maxDelayMs: 600000 } }),
    wrap({ ...base, enabled: false, baseURL: "bad" }),
    wrap({ ...base }, { defaultTemplate: { maxMessages: 80 }, templates: { t: { timeoutMs: 30000 } } }),
    wrap({ ...base, maxRequests: 85 }),
    wrap({ ...base, maxRequests: [80, 90] }),
    wrap({ ...base, maxRequests: [85, 85] }),
    // 应被拒绝
    wrap({ ...base, maxRequests: [0, 90] }),
    wrap({ ...base, maxRequests: [90, 80] }),
    wrap({ ...base, maxRequests: [80] }),
    wrap({ ...base, maxRequests: [80, 85, 90] }),
    wrap({ ...base, maxRequests: [80, 100001] }),
    wrap({ ...base, maxRequests: [80.5, 90] }),
    wrap({ ...base, maxRequests: -1 }),
    wrap({ ...base, baseURL: "https://example.test/v1/responses" }),
    wrap({ ...base, baseURL: "ftp://example.test" }),
    wrap({ ...base, baseURL: "" }),
    wrap({ baseURL: base.baseURL }),
    wrap({ ...base, maxMessages: -1 }),
    wrap({ ...base, maxMessages: 1.5 }),
    wrap({ ...base, maxMessages: 100001 }),
    wrap({ ...base, timeoutMs: 50 }),
    wrap({ ...base, compactionTargetRatio: 0 }),
    wrap({ ...base, compactionTargetRatio: 1.2 }),
    wrap({ ...base, maxRetainedRatio: 2 }),
    wrap({ ...base, protocol: "gemini" }),
    wrap({ ...base, protocol: "chat", enableWebSocket: true }),
    wrap({ ...base, enableWebSocket: true }),
    wrap({ ...base, protocol: "chat", enableSearch: true }),
    wrap({ ...base, models: [] }),
    wrap({ ...base, models: {} }),
    wrap({ ...base, models: [""] }),
    wrap({ ...base, key: [] }),
    wrap({ ...base, key: "k", apiKey: "other" }),
    wrap({ ...base, key: "k", keyPools: { old: ["legacy"] } }),
    wrap({ ...base, models: { coder: { keyPools: "old" } } }),
    wrap({ ...base, summary: { provider: "ghost" } }),
    wrap({ ...base, summary: { timeoutMs: 5 } }),
    wrap({ ...base, summary: { maxTokens: -2 } }),
    wrap({ ...base, contextWindowPrompt: "  " }),
    wrap({ ...base, templates: ["missing"] }),
    wrap({ ...base, diagnostics: "yes" }),
    wrap({ ...base, responses: { enabled: "no" } }),
    wrap({ ...base, retry: [] }),
    wrap({ ...base, retry: null }),
    wrap({ ...base, retry: "off" }),
    wrap({ ...base, retry: { maxRetries: -1 } }),
    wrap({ ...base, retry: { maxRetries: 21 } }),
    wrap({ ...base, retry: { maxRetries: 1.5 } }),
    wrap({ ...base, retry: { initialDelayMs: 600001 } }),
    wrap({ ...base, retry: { maxDelayMs: -1 } }),
    wrap({ ...base, retry: { pool: "x" } }),
    wrap({ ...base, retry: { pool: { sameKeyRetries: 21 } } }),
    wrap({ ...base, retry: { pool: { switchKeyRetries: 1.5 } } }),
  ];
  for (const options of cases) {
    const page = L.validateAll(options).length === 0;
    assert.equal(page, await serverAccepts(options), JSON.stringify(options));
  }
});

test("压缩策略按继承的协议校验模式，并拒绝无效的压缩格式和 SID 轮换提示", async () => {
  for (const protocol of ["responses", "chat", "anthropic"]) {
    for (const compactionMode of ["off", "responses", "model", "pack", ["responses", "pack"], ["model", "pack"]]) {
      const options = wrap({ ...base, compactionMode, sessionRotationFormat: "off" }, { defaultTemplate: { protocol } });
      const accepted = compactionMode !== "responses" || protocol === "responses";
      assert.deepEqual(L.validateAll(options).map(e => e.field), accepted ? [] : ["compactionMode"], JSON.stringify(options));
      assert.equal(await serverAccepts(options), accepted, JSON.stringify(options));
    }
  }
  for (const [field, value] of Object.entries({
    compactionMode: ["off", "model"], compactionTimeoutMs: 99, messageLimitFormat: "off", sessionRotationFormat: "unknown", sessionRotationNotice: "false",
  })) {
    const options = wrap({ ...base, [field]: value });
    assert.deepEqual(L.validateAll(options).map(e => e.field), [field]);
    assert.equal(await serverAccepts(options), false, field);
  }
  for (const useCurrentModel of [false, "false"]) {
    const options = wrap({ ...base, compactionMode: "model", summary: { useCurrentModel } });
    assert.deepEqual(L.validateAll(options).map(e => e.field), [useCurrentModel === false ? "summary.model" : "summary.useCurrentModel"]);
    assert.equal(await serverAccepts(options), false);
  }
});

test("压缩策略在 global、模板和供应商中校验追加内容和追加时机", async () => {
  const places = [
    (field: string, value: unknown) => wrap({ ...base, [field]: value }),
    (field: string, value: unknown) => wrap({ ...base }, { defaultTemplate: { [field]: value } }),
    (field: string, value: unknown) => wrap({ ...base, templates: ["t"] }, { templates: { t: { [field]: value } } }),
  ];
  for (const place of places) for (const postCompactionInput of [false, true, "自定义 {n}", "", " ".repeat(3), null, 0, {}, []]) {
    const accepted = typeof postCompactionInput === "boolean" || (typeof postCompactionInput === "string" && !!postCompactionInput.trim());
    const options = place("postCompactionInput", postCompactionInput);
    assert.equal(L.validateAll(options).length === 0, accepted, JSON.stringify(options));
    assert.equal(await serverAccepts(options), accepted, JSON.stringify(options));
  }
  for (const place of places) for (const [events, accepted] of [
    [["compaction"], true],
    [["sessionRotation"], true],
    [["compaction", "sessionRotation"], true],
    [["sessionRotation", "compaction"], true],
    [[], false],
    [["compaction", "compaction"], false],
    [["sessionRotation", "sessionRotation"], false],
    ["compaction", false],
    [null, false],
    [["compaction", "unknown"], false],
  ] as const) {
    const options = place("postCompactionEvents", events);
    const fields = L.validateAll(options).map((error) => error.field);
    assert.deepEqual(fields, accepted ? [] : ["postCompactionEvents"], JSON.stringify(options));
    assert.equal(await serverAccepts(options), accepted, JSON.stringify(options));
  }
});

test("retry 配置在 global、模板与供应商间递归合并", async () => {
  const options = wrap({ ...base, templates: ["t"], retry: { pool: { switchKeyRetries: 2 } } }, {
    defaultTemplate: { retry: { initialDelayMs: 100, pool: { sameKeyRetries: 1 } } },
    templates: { t: { retry: { maxDelayMs: 1000 } } },
  });
  assert.deepEqual(L.mergedFor(options, options.providers.main).retry, {
    initialDelayMs: 100, pool: { sameKeyRetries: 1, switchKeyRetries: 2 }, maxDelayMs: 1000,
  });
  assert.equal(L.validateAll(options).length, 0);
  assert.equal(await serverAccepts(options), true);
});

test("balance_key 仅在账号和池绑定中接受令牌或 JSON 对象字符串", async () => {
  const placements = [
    (balance_key: unknown) => wrap({ ...base, key: { key: "api", balance_key } }),
    (balance_key: unknown) => wrap({ ...base, apiKey: { key: "api", balance_key }, key: undefined }),
    (balance_key: unknown) => wrap({ ...base, key: { keys: ["api"], balance_key } }),
    (balance_key: unknown) => wrap({ ...base, key: { keys: [{ key: "api", balance_key }] } }),
    (balance_key: unknown) => wrap({ baseURL: base.baseURL }, { defaultTemplate: { key: { key: "api", balance_key } } }),
    (balance_key: unknown) => wrap({ baseURL: base.baseURL, templates: ["t"] }, { templates: { t: { key: { keys: [{ key: "api", balance_key }] } } } }),
  ];
  const valid = ["balance", "  legacy  ", JSON.stringify({ key: "token" }),
    JSON.stringify({ key: "token", user_id: 42 }), JSON.stringify({ key: "token", user_id: " 0042 ", metadata: { keep: true } }),
    JSON.stringify({ key: "token", user_id: "9007199254740991" })];
  const invalid = [1, {}, [], ["valid"], { key: "token" }, "{broken", " {} ",
    JSON.stringify({ key: " " }), JSON.stringify({ key: 1 }),
    ...[0, -1, 1.5, 9007199254740992, "0", "000", "-1", "1.5", "1e2", "", " ", "9007199254740992", null, true, {}, []].map((user_id) => JSON.stringify({ key: "token", user_id }))];
  for (const place of placements) for (const [values, accepted] of [[valid, true], [invalid, false]] as const) for (const balance_key of values) {
    const options = place(balance_key);
    assert.equal(L.validateAll(options).length === 0, accepted, JSON.stringify(options));
    assert.equal(await serverAccepts(options), accepted, JSON.stringify(options));
  }
});

test("配置级 balance_key 拒绝并提示迁移到账号对象，包括未引用模板", async () => {
  for (const options of [
    wrap({ ...base, balance_key: "old" }),
    wrap({ ...base, enabled: false, balance_key: "old" }),
    wrap({ ...base }, { defaultTemplate: { balance_key: "old" } }),
    wrap({ ...base }, { templates: { unused: { balance_key: "old" } } }),
  ]) {
    assert.ok(L.validateAll(options).some((error) => error.field === "balance_key" && /迁移.*账号对象/.test(error.message)));
    assert.equal(await serverAccepts(options), false);
  }
});

test("余额样式在供应商、全局与模板中的页面校验和服务端一致", async () => {
  const placements = [
    (balance: unknown) => wrap({ ...base, balance }),
    (balance: unknown) => wrap({ ...base }, { defaultTemplate: { balance } }),
    (balance: unknown) => wrap({ ...base, templates: ["t"] }, { templates: { t: { balance } } }),
  ];
  const valid = [undefined, true, false, "openai", "sub2api", "deepseek", "newapi", "none",
    { type: "preset", preset: "sub2api" }, { type: "code", source: "return 0;" }, { type: "module", source: "./balance.mjs" }];
  const invalid = [null, "true", "false", "OpenAI", "", 0, 1, {}, [], { type: "preset", preset: "none" },
    { type: "code", source: " " }, { type: "module", source: "https://example.test/a.js" }];
  for (const place of placements) for (const [values, expected] of [[valid, true], [invalid, false]] as const) for (const balance of values) {
    const options = place(balance);
    const errors = L.validateAll(options);
    assert.equal(errors.length === 0, expected, JSON.stringify(options));
    assert.equal(await serverAccepts(options), expected, JSON.stringify(options));
    if (!expected) assert.ok(errors.some((e) => e.field === "balance" || e.field === "balance.source"));
  }
});

test("签到配置在供应商、全局与模板中的页面校验和服务端一致", async () => {
  const placements = [
    (checkin: unknown) => wrap({ ...base, checkin }),
    (checkin: unknown) => wrap({ ...base }, { defaultTemplate: { checkin } }),
    (checkin: unknown) => wrap({ ...base, templates: ["t"] }, { templates: { t: { checkin } } }),
  ];
  const valid = [undefined, false,
    { type: "module", source: "./checkin.js" },
    { type: "module", source: " ../supplier/checkin.mjs " },
    { type: "module", source: "/opt/supplier/checkin.mjs" },
    { type: "module", source: "C:\\supplier\\checkin.mjs" },
    { type: "module", source: "z:/supplier/checkin.js" },
    { type: "module", source: "\\\\server\\supplier\\checkin.mjs" },
    { type: "upload", source: "export default async function(ctx) { return { outcome: 'done' }; }" },
    { type: "code", source: "const response = await ctx.fetch(\"checkin\", { headers: ctx.headers }); return { outcome: \"done\" };" },
    { type: "code", source: "return { outcome: \"inactive\" };", timeoutMs: 100 },
    { type: "module", source: "./checkin.mjs", timeoutMs: 15000 },
    ...Array.from(presets.keys(), preset => ({ type: "preset", preset })),
    { type: "preset", preset: "xingchi", timeoutMs: 100 },
    { type: "code", source: "return {};", headers: {} },
    { type: "code", source: "return {};", headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "accept-language": "zh-CN,zh;q=0.9",
    } },
    ...["module", "code"].flatMap((type) => ["", "custom-refresh"].map((refreshToken) => ({ type, source: "return {};", refreshToken }))),
    ...[null, false, 1, {}, [], "", "node:fs"].map((source) => ({ type: "preset", preset: "xingchi", source })),
  ];
  const invalid = [null, true, 0, 1, "./checkin.mjs", [], {}, { timeoutMs: 15000 },
    { source: "./checkin.mjs" }, { type: "module" }, { type: "code" },
    { type: "other", source: "x" }, { type: false, source: "x" },
    ...[undefined, null, "", " \n ", 42, [], {}].map((source) => ({ type: "upload", source })),
    ...[undefined, null, "", " \n ", 42, [], {}].map((source) => ({ type: "code", source })),
    ...["https://example.test/checkin.mjs", "http://example.test/checkin.js", "data:text/javascript,export default 1", "node:fs", "file:///tmp/checkin.mjs", "ftp://example.test/checkin.js", "custom+module:x", "HTTPS://example.test/checkin.js", "C:relative.js"].map((source) => ({ type: "module", source })),
    ...[null, [], "x", { "x-test": 1 }].map((headers) => ({ type: "code", source: "return {};", headers })),
    ...["authorization", "X-API-Key", "api-key", "Cookie", "Proxy-Authorization"].map((name) => ({
      type: "code", source: "return {};", headers: { [name]: "value" },
    })),
    ...[0, 99, -100, 100.5, "15000", true, null, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].flatMap((timeoutMs) => [
      { type: "code", source: "return {};", timeoutMs }, { type: "preset", preset: "xingchi", credential: "panel-jwt", timeoutMs },
    ]),
    ...[undefined, null, "", "Xingchi", "other", "__proto__", "constructor", "toString", 1, [], {}].map((preset) => ({ type: "preset", preset, credential: "panel-jwt" })),
    ...[undefined, null, "", " \n ", 1, true, [], {}].map((credential) => ({ type: "preset", preset: "xingchi", credential })),
    ...[undefined, null, "", " \n ", 1, true, [], {}].map((credential) => ({ type: "preset", preset: "omniai", credential })),
    { type: "preset", preset: "omniai", credential: "refresh", refreshToken: 1 },
    ...[null, 1, false, [], {}].flatMap((credential) => ["module", "code"].map((type) => ({ type, source: "./checkin.mjs", credential }))),
    ...[null, 1, false, [], {}].flatMap((refreshToken) => ["preset", "module", "code"].map((type) => ({ type, preset: "xingchi", source: "return {};", credential: "panel-jwt", refreshToken }))),
    ...[null, 1, false, [], {}].map((credential) => ({ type: "preset", preset: "xingchi", credential, refreshToken: "refresh-token" })),
    { type: "preset", preset: "xingchi", credentials: [] },
    { type: "preset", preset: "omniai", credentials: ["valid", " "] },
    ...[null, 1, false, {}, "token"].map((credentials) => ({ type: "code", source: "return {};", credentials })),
    ...[undefined, "", " \n "].flatMap((credential) => [undefined, "", " \t "].map((refreshToken) => ({ type: "preset", preset: "xingchi", credential, refreshToken }))),
  ];
  for (const place of placements) for (const [values, expected] of [[valid, true], [invalid, false]] as const) for (const checkin of values) {
    const options = place(checkin);
    if (expected && typeof checkin === "object" && checkin && "type" in checkin && checkin.type === "preset") {
      const preset = presets.get(String("preset" in checkin && checkin.preset)).metadata;
      if (preset.baseURLs) options.providers.main.baseURL = preset.baseURLs[0];
      options.providers.main.key = { key: "k", cred: preset.credential.mode === "login" ? JSON.stringify({ username: "alice", secret: "fixture" }) : "preset-cred" };
    }
    assert.equal(L.validateAll(options).length === 0, expected, JSON.stringify(options));
    assert.equal(await serverAccepts(options), expected, JSON.stringify(options));
  }
});

test("签到错误使用 checkin.type/source/timeoutMs 字段，并要求有效的完整对象", () => {
  const errors = L.validateLayer({ checkin: { timeoutMs: 0 } });
  assert.deepEqual(errors.map((e) => e.field).sort(), ["checkin.source", "checkin.timeoutMs", "checkin.type"]);
  assert.deepEqual(L.validateLayer({ checkin: { type: "module", source: "node:fs" } }).map((e) => e.field), ["checkin.source"]);
  for (const [options, scope] of [
    [wrap({ ...base, checkin: { type: "code", source: " " } }), "provider:main"],
    [wrap({ ...base }, { defaultTemplate: { checkin: { type: "code", source: " " } } }), "defaultTemplate"],
    [wrap({ ...base, templates: ["t"] }, { templates: { t: { checkin: { type: "code", source: " " } } } }), "template:t"],
  ] as const) assert.ok(L.validateAll(options).some((e) => e.scope === scope && e.field === "checkin.source"));
});

test("签到按全局、模板顺序与供应商递归合并，并对合并后的字段交叉校验", async () => {
  const global = { checkin: { type: "module", source: "./checkin.mjs", timeoutMs: 45000 } };
  const templates = { code: { checkin: { type: "code" } }, body: { checkin: { source: "return { outcome: \"done\" };" } } };
  const options = wrap({ ...base, templates: ["code", "body"], checkin: { timeoutMs: 100 } }, { defaultTemplate: global, templates });
  const merged = L.mergedFor(options, options.providers.main);
  assert.deepEqual(merged.checkin, { type: "code", source: "return { outcome: \"done\" };", timeoutMs: 100 });
  assert.deepEqual(merged.checkin, configurations(options)[0].checkin);
  assert.deepEqual(global.checkin, { type: "module", source: "./checkin.mjs", timeoutMs: 45000 }, "合并不改写继承配置");
  const cases: [TestOptions, boolean][] = [
    [options, true],
    [wrap({ ...base, checkin: { type: "code" } }, { defaultTemplate: global }), true],
    [wrap({ ...base, checkin: { timeoutMs: 100 } }, { defaultTemplate: global }), true],
    [wrap({ ...base, checkin: false }, { defaultTemplate: global }), true],
    [wrap({ ...base, checkin: { timeoutMs: 100 } }), false],
    [wrap({ ...base, checkin: {} }, { defaultTemplate: { checkin: false } }), false],
    [wrap({ ...base, templates: ["url"] }, { defaultTemplate: global, templates: { url: { checkin: { source: "https://example.test/x.mjs" } } } }), false],
    [wrap({ ...base, checkin: { type: "module" } }, { defaultTemplate: { checkin: { type: "code", source: "node:fs" } } }), false],
    [wrap({ ...base, checkin: { type: "code", source: "return {};" } }, { defaultTemplate: { checkin: false } }), true],
    [wrap({ ...base, enabled: false, checkin: { timeoutMs: 0 } }), true],
  ];
  for (const [config, expected] of cases) {
    assert.equal(L.validateAll(config).length === 0, expected, JSON.stringify(config));
    assert.equal(await serverAccepts(config), expected, JSON.stringify(config));
  }
  assert.ok(L.validateAll(cases[6][0]).some((e) => e.scope === "provider:main" && e.field === "checkin.source"), "URL 规则使用继承的 type");
});

test("签到模式切换共用 source，保留凭据和超时，关闭与重置遵循替换/删除约定", () => {
  const original = { type: "upload", source: "export default async function(ctx) { return {}; }", timeoutMs: 23000, refreshToken: "refresh-token" };
  const code = L.checkinForMode(original, "code");
  assert.deepEqual(code, { ...original, type: "code" });
  assert.notEqual(code, original);
  assert.equal(original.type, "upload");
  assert.deepEqual(L.checkinForMode(code, "upload"), original);
  const preset = L.checkinForMode(code, "preset");
  assert.deepEqual(preset, { ...original, type: "preset", preset: "xingchi" });
  assert.deepEqual(L.checkinForMode(preset, "code"), { ...code, preset: "xingchi" });
  assert.deepEqual(L.checkinForMode(code, "custom"), code);
  assert.deepEqual(L.checkinForMode(undefined, "preset"), { type: "preset", preset: "xingchi" });
  assert.deepEqual(L.checkinForMode(false, "code"), { type: "code", source: "" });
  assert.deepEqual(L.checkinForMode(undefined, "custom"), { type: "code", source: "" });
  assert.deepEqual(L.checkinForMode({ type: "module", source: "./old.mjs", credential: "token" }, "custom"), { type: "code", source: "" });
  assert.equal(L.checkinForMode(code, "disabled"), false);
  assert.equal(L.checkinForMode(code, ""), undefined);
  const options = wrap({ ...base, checkin: L.checkinForMode(code, "disabled") }, { defaultTemplate: { checkin: original } });
  assert.equal(L.mergedFor(options, options.providers.main).checkin, false);
  L.setPath(options.providers.main, ["checkin"], L.checkinForMode(code, ""));
  assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, original);
  assert.equal(Object.hasOwn(options.providers.main, "checkin"), false);
});

test("预设签到策略可分层继承，签到凭据按 API key 账号独立启用", async () => {
  const options = wrap({ ...base, key: { key: "api-key", cred: "account-cred" }, templates: ["checkin"] }, {
    defaultTemplate: { checkin: { type: "preset", preset: "xingchi" } },
    templates: { checkin: { checkin: { timeoutMs: 20000 } } },
  });
  assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, configurations(options)[0].checkin);
  assert.equal(L.validateAll(options).length, 0);
  assert.equal(await serverAccepts(options), true);
  for (const config of [
    wrap({ ...base, checkin: { type: "preset", preset: "xingchi" } }),
    wrap({ ...base, key: [{ key: "one", cred: "bound-one" }, { key: "two" }], checkin: { type: "preset", preset: "xingchi" } }),
  ]) {
    assert.equal(L.validateAll(config).length, 0);
    assert.equal(await serverAccepts(config), true);
  }
  const legacy = wrap({ ...base, checkin: { type: "preset", preset: "xingchi", credential: "old-config-credential" } });
  assert.equal(L.validateAll(legacy).length, 0);
  assert.equal(await serverAccepts(legacy), true);
  assert.deepEqual(L.validateLayer({ checkin: { type: "preset", preset: "xingchi" } }, { partialCheckin: true }), []);
  assert.deepEqual(L.validateLayer({ checkin: { type: "preset", credential: "old" } }, { partialCheckin: true }), []);
});

test("旧版 checkin 凭据仍通过配置校验以便升级迁移", async () => {
  const single = wrap({ ...base, checkin: { type: "preset", preset: "xingchi", credential: "old-refresh" } });
  assert.equal(L.validateAll(single).length, 0);
  assert.equal(await serverAccepts(single), true);
  const multiple = wrap({ ...base, key: ["key-one", "key-two"], checkin: {
    type: "preset", preset: "xingchi", credentials: ["refresh-one", "refresh-two"],
  } });
  assert.equal(L.validateAll(multiple).length, 0);
  assert.equal(await serverAccepts(multiple), true);
  assert.ok(L.validateLayer({ checkin: { type: "code", credentials: ["valid", " "] } }).some((error) => error.field === "checkin.credentials"));
});

test("浏览器签到校验不编译、执行用户代码或导入本地模块", () => {
  const sandbox: { URL: typeof URL; CheckinPresets: typeof CheckinPresets; BalancePresets: typeof BalancePresets; Function(): never; eval(): never; AutocompactLogic?: typeof L; executed?: boolean } = {
    URL, CheckinPresets, BalancePresets, Function() { throw new Error("不能编译代码"); }, eval() { throw new Error("不能执行代码"); },
  };
  for (const script of [pageScript("checkin-cron"), readFileSync(new URL("../../page/telegram-config.js", import.meta.url), "utf8"), pageScript("logic")]) {
    runInNewContext(script, sandbox, {
      importModuleDynamically() { throw new Error("不能导入模块"); },
    });
  }
  for (const checkin of [
    { type: "module", source: "./does-not-exist.mjs" },
    { type: "preset", preset: "xingchi", source: "globalThis.executed = true;" },
    { type: "upload", source: "globalThis.executed = true; export default async function(ctx) {}" },
    { type: "code", source: "globalThis.executed = true; throw new Error('must not run');" },
    { type: "code", source: "return await (" },
    { type: "code", source: "export default async function(ctx) {}" },
    { type: "code", source: "async (ctx) => { return {}; }" },
  ]) {
    const provider: PageObject = { ...base, checkin };
    if (checkin.type === "preset") provider.key = { key: "k", cred: "preset-cred" };
    assert.equal(sandbox.AutocompactLogic.validateAll(wrap(provider)).length, 0, "浏览器只检查非空文本，不做 JS 语法分析");
  }
  assert.equal(sandbox.executed, undefined);
});

const telegramAccounts = { apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef", accounts: ["personal", "work"] };

test("Telegram Accounts 仅全局合法，无供应商、禁用项和未引用模板也校验，错误不泄露输入", async () => {
  for (const apiId of [1, 2147483647]) {
    const options = { providers: {}, telegramAccounts: { ...telegramAccounts, apiId, apiHash: telegramAccounts.apiHash.toUpperCase() } };
    assert.deepEqual(L.validateAll(options), []);
    assert.equal(await serverAccepts(options), true);
    assert.equal(Object.hasOwn(L.mergedFor(options, {}), "telegramAccounts"), false);
  }
  const invalid: unknown[] = [null, [], {}, { ...telegramAccounts, session: "sensitive" }, { ...telegramAccounts, password: "sensitive" },
    ...[null, [], { missing: { session: "x", userId: "1" } }, { personal: { session: "x", userId: "0" } },
      { personal: { session: "x", userId: "1", password: "secret" } }].map(sessions => ({ ...telegramAccounts, sessions })),
    ...[0, 2147483648, 1.5, "12345"].map((apiId) => ({ ...telegramAccounts, apiId })),
    ...[null, "sensitive", "g".repeat(32)].map((apiHash) => ({ ...telegramAccounts, apiHash })),
    ...[[], "personal", ["personal", "personal"], [1], [""], ["_bad"], ["Invalid"], ["sensitive text"]].map((accounts) => ({ ...telegramAccounts, accounts }))];
  const cases: [TestOptions, PageScope][] = [
    [{ providers: {}, defaultTemplate: { telegramAccounts } }, "defaultTemplate"],
    [{ providers: {}, templates: { unused: { enabled: false, telegramAccounts } } }, "template:unused"],
    [wrap({ enabled: false, telegramAccounts }), "provider:main"],
    [wrap({ ...base, telegramAccounts }), "provider:main"],
  ];
  for (const value of invalid) cases.push([{ providers: {}, telegramAccounts: value as TelegramAccounts }, "telegram"]);
  for (const [options, scope] of cases) {
    const errors = L.validateAll(options);
    assert.ok(errors.some((error) => error.scope === scope && error.field === "telegramAccounts"), scope);
    assert.doesNotMatch(JSON.stringify(errors), /sensitive|0123456789abcdef|personal/);
    assert.equal(await serverAccepts(options), false, scope);
  }
});

// happy-dom 挂载构建后的 Vue 配置页；不加载或执行用户签到代码。
const loadPage = (options: TestOptions, runtime?: PageObject) => pageDom(options, runtime as never);

 test("Cron 始终显示并继承，旧调度开关保存时非变异清除", async () => {
  const cron = "5 0,12 * * *";
  const options = wrap({ ...base, templates: ["t"], advancedAutoCheckin: false }, {
    defaultTemplate: { advancedAutoCheckin: "obsolete" }, templates: { t: { advancedAutoCheckin: null, checkinCron: cron } },
  });
  const original = L.clone(options);
  const page = await loadPage(options);
  assert.equal(page.field("高级自动签到服务"), undefined);
  assert.equal(page.byLabel("签到 Cron").attrs.placeholder, `继承：${cron}`);
  page.byLabel("签到 Cron").fire("input", "1 * * * *");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main, { ...base, templates: ["t"], checkinCron: "1 * * * *" });
  assert.deepEqual(page.saved().templates.t, { checkinCron: cron });
  assert.equal(page.saved().defaultTemplate, undefined);
  assert.deepEqual(options, original);
  assert.deepEqual(L.pruned(options), { providers: { main: { ...base, templates: ["t"] } }, templates: { t: { checkinCron: cron } } });
  page.field("签到 Cron").children[0].children.find(el => el.tag === "button").fire("click");
  assert.equal(page.byLabel("签到 Cron").attrs.placeholder, `继承：${cron}`);
});

test("图形化 Cron 编辑继承的时间，保留其他段的范围、步长和周日别名", async () => {
  const cron = "1-10/2,20 */6 * 1-12/2 7";
  const page = await loadPage(wrap(base, { defaultTemplate: { checkinCron: cron } }));
  assert.ok(page.field("签到 Cron"));
  const click = (label: string) => page.byLabel(label).fire("click");
  const pressed = (label: string) => page.byLabel(label).attrs["aria-pressed"];
  const input = page.byLabel("签到 Cron");
  click("编辑分钟");
  assert.equal(pressed("分钟 03"), "true");
  assert.equal(pressed("分钟 04"), "false");
  assert.equal(input.value, "");
  page.byLabel("分钟步长").fire("change", "15");
  assert.equal(pressed("分钟 15"), "true");
  assert.equal(input.value, "*/15 */6 * 1-12/2 7");
  click("编辑星期");
  assert.equal(pressed("星期 周日"), "true");
  click("星期 周一");
  assert.equal(input.value, "*/15 */6 * 1-12/2 0,1");
  input.fire("input", "5 0 * * 1-5");
  assert.equal(pressed("星期 周日"), "false");
  assert.equal(pressed("星期 周五"), "true");
  click("编辑小时");
  click("小时 12");
  click("编辑日期");
  click("日期 31");
  assert.match(page.field("签到 Cron").textContent, /匹配任一项/);
  click("日期 31");
  click("编辑月份");
  click("月份 12");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.checkinCron, "5 0,12 * 12 1-5");
  assert.equal(page.saved().defaultTemplate.checkinCron, cron);
});

 test("无效 Cron 原字段可见且阻止保存，清空后恢复默认计划", async () => {
  const page = await loadPage(wrap(base));
  page.byLabel("签到 Cron").fire("input", "*/0 * * * *");
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  assert.match(page.field("签到 Cron").textContent, /必须是有效的五段 Cron/);
  page.byLabel("签到 Cron").fire("input", "");
  page.byLabel("编辑分钟").fire("click");
  assert.equal(page.byLabel("分钟 05").attrs["aria-pressed"], "true");
  assert.equal(page.roots.save.disabled, true);
});

test("三级签到调度错误定位到原字段，未使用模板和 JSON 保存也拦截", async () => {
  const page = await loadPage(wrap(base));
  page.nav("导入/导出").fire("click");
  for (const [scope, path] of [["defaultTemplate", "defaultTemplate"], ["template:t", "templates.t"], ["provider:main", "providers.main"]]) {
    for (const [field, values, message] of [
      ["checkinCron", [null, " ", "60 0 * * *", "* * * * * *", "*/0 * * * *"], "必须是有效的五段 Cron 表达式（分 时 日 月 周）"],
    ] as const) for (const value of values) {
      const options = wrap({ ...base }, { defaultTemplate: {}, templates: { t: {} } });
      L.setPath(options, [...path.split("."), field], value);
      assert.deepEqual(L.validateAll(options), [{ scope, field, message }]);
      assert.throws(() => configurations(options), { message: `${path}.${field} ${message}` });
      assert.equal(await serverAccepts(options), false);
      await page.importFile(JSON.stringify(options));
      await page.roots.save.fire("click");
      assert.ok(page.roots.status.textContent.includes(`${field} ${message}`));
      assert.equal(page.saved(), undefined);
    }
  }
  const valid = wrap({ ...base, advancedAutoCheckin: false, checkinCron: "5 0,12 * * *" });
  await page.importFile(JSON.stringify(valid));
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), { version: 3, ...L.pruned(valid) });
  const disabled = wrap({ enabled: false, checkinCron: null, advancedAutoCheckin: "true" });
  assert.deepEqual(L.validateAll(disabled), []);
  assert.equal(await serverAccepts(disabled), true);
});

function toggleMethod(page: Awaited<ReturnType<typeof loadPage>>, label: string) {
  const field = page.byLabel(label);
  const input = field.el as HTMLInputElement;
  input.checked = !input.checked;
  field.fire("change");
}

test("多选压缩方式和共享超时覆盖模板，跳过未选择的摘要供应商", async () => {
  const page = await loadPage(wrap({ ...base }, { defaultTemplate: { summary: { provider: "missing" } } }));
  page.nav("main").fire("click");
  page.byLabel("消息超限后").fire("click");
  toggleMethod(page, "模型摘要");
  assert.ok(!page.byLabel("压缩模型"));
  page.byLabel("压缩超时（ms）").fire("input", "8000");
  await page.roots.save.fire("click");
  const saved = page.saved();
  assert.deepEqual(saved.providers.main.compactionMode, ["responses", "pack"]);
  assert.equal(saved.providers.main.compactionTimeoutMs, 8000);
  assert.equal(await serverAccepts(saved), true);
});

test("压缩策略按层保存两种超限操作、压缩目标比例、强制压缩阈值和客户端提示", async () => {
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, { templates: { t: {} } }));
  page.nav("默认模板").fire("click");
  page.byLabel("消息超限后").fire("click");
  toggleMethod(page, "原生压缩");
  toggleMethod(page, "模型摘要");
  page.byLabel("调用次数超限后").fire("change", "dialogue");
  page.byLabel("调用次数上限").fire("input", "40");
  page.field("压缩目标比例").children.find(el => el.tag === "input").fire("input", "0.7");
  page.field("强制压缩阈值").children.find(el => el.tag === "input").fire("input", "0.85");
  page.byLabel("会话 ID 轮换提示").fire("change", "true");
  page.byLabel("压缩提示").fire("change", "true");
  page.nav("t").fire("click");
  assert.ok(page.byLabel("压缩模型"));
  page.byLabel("消息超限后").fire("click");
  toggleMethod(page, "本地打包");
  page.byLabel("调用次数超限后").fire("change", "newSession");
  assert.ok(page.field("强制压缩阈值"));
  assert.ok(page.field("压缩目标比例"));
  page.nav("main").fire("click");
  assert.equal(page.byLabel("调用次数超限后").children[0].textContent, "继承（总结后开启新会话）");
  page.byLabel("调用次数超限后").fire("change", "off");
  page.byLabel("会话 ID 轮换提示").fire("change", "false");
  await page.roots.save.fire("click");
  const saved = page.saved();
  assert.deepEqual(saved.defaultTemplate, {
    compactionMode: "pack", maxRequests: 40, sessionRotationFormat: "dialogue", sessionRotationNotice: true,
    compactionNotice: true, compactionTargetRatio: 0.7, maxRetainedRatio: 0.85,
  });
  assert.deepEqual(saved.templates.t, { compactionMode: "off", sessionRotationFormat: "newSession" });
  assert.deepEqual(saved.providers.main, { ...base, templates: ["t"], sessionRotationFormat: "off", sessionRotationNotice: false });
  const effective = L.mergedFor(saved, saved.providers.main);
  assert.equal(effective.compactionMode, "off");
  assert.equal(effective.sessionRotationFormat, "off");
  assert.equal(effective.sessionRotationNotice, false);
  assert.equal(await serverAccepts(saved), true);
});

test("消息打包与轮换摘要独立，只有启用轮换时才需要摘要供应商", async () => {
  const options = wrap({ ...base, protocol: "chat", sessionRotationFormat: "dialogue", maxRequests: 0 },
    { defaultTemplate: { maxRequests: 40, enablePack: false, summary: { provider: "missing" } } });
  const page = await loadPage(options);
  page.nav("main").fire("click");
  page.byLabel("消息超限后").fire("click");
  assert.ok(!page.byLabel("原生压缩"));
  toggleMethod(page, "本地打包");
  toggleMethod(page, "模型摘要");
  assert.equal(page.byLabel("消息超限后").textContent, "本地打包");
  assert.ok(page.byLabel("压缩模型"));
  assert.equal(page.byLabel("启用 pack"), undefined);
  assert.equal(page.byLabel("调用次数超限后").value, "dialogue");
  await page.roots.save.fire("click");
  const saved = page.saved();
  assert.equal(saved.providers.main.compactionMode, "pack");
  assert.equal(saved.providers.main.sessionRotationFormat, "dialogue");
  assert.equal(await serverAccepts(saved), true);
  delete saved.providers.main.maxRequests;
  assert.deepEqual(L.validateAll(saved).map(error => error.field), ["summary.provider"]);
  assert.equal(await serverAccepts(saved), false);
});

test("调用次数上限表单支持固定整数与随机区间 [最小, 最大] 编辑与继承", async () => {
  const options = wrap({ ...base }, { defaultTemplate: { maxRequests: [80, 90] } });
  const page = await loadPage(options);
  page.nav("main").fire("click");
  assert.equal(page.byLabel("调用次数上限").attrs.placeholder, "继承：80");
  assert.equal(page.byLabel("调用次数上限最大值").attrs.placeholder, "继承：90");
  page.byLabel("调用次数上限").fire("input", "75");
  page.byLabel("调用次数上限最大值").fire("input", "85");
  await page.roots.save.fire("click");
  let saved = page.saved();
  assert.deepEqual(saved.providers.main.maxRequests, [75, 85]);
  assert.equal(await serverAccepts(saved), true);
  // 清空最大值后自动退回单个固定整数
  page.byLabel("调用次数上限最大值").fire("input", "");
  await page.roots.save.fire("click");
  saved = page.saved();
  assert.equal(saved.providers.main.maxRequests, 75);
  assert.equal(await serverAccepts(saved), true);
});

test("压缩模型可从目标供应商选择别名，供应商也能覆盖模板切回本模型", async () => {
  const options = wrap({ ...base, templates: ["t"] }, { templates: { t: { compactionMode: "model" } } });
  options.providers.helper = { ...base, models: { quick: { id: "small-id" } } };
  const page = await loadPage(options);
  page.nav("t").fire("click");
  page.byLabel("压缩模型").fire("change", "false");
  page.byLabel("压缩供应商").fire("change", "helper");
  assert.equal(page.document.querySelector("#summary-models option")?.getAttribute("value"), "quick");
  page.byLabel("模型别名或 ID").fire("input", "quick");
  page.nav("main").fire("click");
  page.byLabel("压缩模型").fire("change", "true");
  assert.equal(page.byLabel("压缩供应商"), undefined);
  await page.roots.save.fire("click");
  const saved = page.saved();
  assert.deepEqual(saved.templates.t.summary, { useCurrentModel: false, provider: "helper", model: "quick" });
  assert.deepEqual(saved.providers.main.summary, { useCurrentModel: true });
  assert.equal(await serverAccepts(saved), true);
});

test("压缩策略在三种协议间继承，两个提示词各自预填并按原文保存", async () => {
  const page = await loadPage(wrap({ ...base, protocol: "anthropic", templates: ["t"] }, {
    defaultTemplate: { protocol: "responses", maxMessages: 80 }, templates: { t: { protocol: "chat" } },
  }));
  const mode = () => {
    const select = page.byLabel("追加用户输入");
    assert.ok(select, "未找到追加用户输入选项");
    return select;
  };
  page.nav("默认模板").fire("click");
  assert.equal(mode().children[0].textContent, "默认（关闭）");
  mode().fire("change", "builtin");
  page.nav("t").fire("click");
  assert.equal(mode().children[0].textContent, "继承（内置提示词）");
  mode().fire("change", "off");
  page.nav("main").fire("click");
  assert.equal(mode().children[0].textContent, "继承（关闭）");
  mode().fire("change", "custom");
  const input = page.byLabel("自定义追加用户输入")!;
  assert.equal(input.value, DEFAULT_POST_COMPACTION_INPUT);
  const custom = ["  继续处理 {n}", "保留换行。  "].join(String.fromCharCode(10));
  input.fire("input", custom);
  page.byLabel("节约上下文提示词")!.fire("change", "custom");
  const prompt = page.byLabel("自定义节约上下文提示词")!;
  assert.equal(prompt.value, CONTEXT_WINDOW_PROMPT);
  prompt.fire("input", "窗口 {n}");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().defaultTemplate, { protocol: "responses", maxMessages: 80, postCompactionInput: true });
  assert.deepEqual(page.saved().templates.t, { protocol: "chat", postCompactionInput: false });
  assert.deepEqual(page.saved().providers.main, { ...base, protocol: "anthropic", templates: ["t"], postCompactionInput: custom, contextWindowPrompt: "窗口 {n}" });
});

test("追加时机按层保存事件数组，供应商选择继承后恢复模板的追加时机", async () => {
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, {
    defaultTemplate: { postCompactionInput: true }, templates: { t: {} },
  }));
  const timing = () => {
    const select = page.byLabel("追加时机");
    assert.ok(select?.tag === "select", "未找到追加时机下拉列表");
    return select;
  };
  const choices = [["默认模板", "sessionRotation"], ["t", "both"], ["main", "compaction"]];
  for (const [scope, value] of choices) {
    page.nav(scope).fire("click");
    assert.equal(timing().children.find((option) => option.selected)?.value, "", scope);
    timing().fire("change", value);
  }
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().defaultTemplate.postCompactionEvents, ["sessionRotation"]);
  assert.deepEqual(page.saved().templates.t.postCompactionEvents, ["compaction", "sessionRotation"]);
  assert.deepEqual(page.saved().providers.main.postCompactionEvents, ["compaction"]);

  for (const [scope, value] of choices) {
    page.nav(scope).fire("click");
    assert.equal(timing().value, value, scope);
  }
  timing().fire("change", "");
  await page.roots.save.fire("click");
  const saved = page.saved();
  assert.equal(Object.hasOwn(saved.providers.main, "postCompactionEvents"), false);
  assert.deepEqual(L.mergedFor(saved, saved.providers.main).postCompactionEvents, ["compaction", "sessionRotation"]);
});

test("协议多选校验与服务一致，路由目录只列出有权访问模型的账号协议", async () => {
  for (const key of [
    { key: "k", protocols: [] }, { key: "k", protocols: ["unknown"] }, { key: "k", protocols: "chat" },
    { keys: [{ key: "k", protocols: ["chat"] }] }, { key: "k", protocol: "chat", protocols: ["responses"] },
  ]) {
    const options = wrap({ ...base, key });
    assert.ok(L.validateAll(options).length);
    assert.equal(await serverAccepts(options), false);
  }
  const options = wrap({ ...base, enableWebSocket: true, key: [
    { id: "a", key: "one", protocols: ["chat", "anthropic"] }, { id: "b", keys: ["two"], protocols: ["responses"] },
  ], models: { limited: { keys: "a" }, all: {} } });
  assert.deepEqual(L.validateAll(options), []);
  assert.equal(await serverAccepts(options), true);
  assert.deepEqual(L.takeoverDerived(options).limited.protocols, ["anthropic", "chat"]);
});

test("账号和池可独立多选协议，字符串账号升级保留继承凭据", async () => {
  const page = await loadPage(wrap({ ...base, cred: "legacy", key: ["first", { id: "pool", keys: ["second"], protocols: ["chat"] }] }));
  page.nav("main").fire("click");
  function toggle(label: string, checked: boolean) {
    const field = page.byLabel(label);
    (field.el as HTMLInputElement).checked = checked;
    field.fire("change");
  }
  assert.equal(page.byLabel("账号 1 Responses").disabled, true);
  toggle("账号 1 Chat Completions", true);
  toggle("账号 1 Messages", true);
  toggle("账号 2 Messages", true);
  toggle("账号 2 Chat Completions", false);
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [
    { key: "first", protocols: ["responses", "anthropic", "chat"], cred: "legacy" },
    { id: "pool", keys: ["second"], protocols: ["anthropic"] },
  ]);
});

test("供应商首屏展示接入信息，模型能力与请求处理分别保存", async () => {
  const page = await loadPage(wrap(base));
  page.nav("main").fire("click");
  const panel = () => page.document.querySelector('dialog[open] [role="tabpanel"]:not([hidden])')!;
  assert.match(panel().textContent!, /供应商 ID.*Base URL.*引用模板/);
  page.all().find(el => el.attrs.role === "tab" && el.textContent === "模型")!.fire("click");
  assert.match(panel().textContent!, /通用搜索/);
  assert.equal(page.field("Alpha 搜索"), undefined);
  page.field("通用搜索").children.find(el => el.tag === "select").fire("change", "true");
  page.all().find(el => el.attrs.role === "tab" && el.textContent === "请求")!.fire("click");
  assert.match(panel().textContent!, /剥离子代理特征/);
  page.field("剥离子代理特征").children.find(el => el.tag === "select").fire("change", "true");
  page.field("使用 Codex 风格的请求").children.find(el => el.tag === "select").fire("change", "true");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.enableSearch, true);
  assert.equal(page.saved().providers.main.useCodexHeaders, true);
  assert.equal(page.saved().providers.main.stripSubagent, true);
});

test("连接页可设置 Codex TLS 和通用重试次数，保留继承和账号池覆盖", async () => {
  const page = await loadPage(wrap({ ...base, retry: { pool: { sameKeyRetries: 0 } } },
    { defaultTemplate: { retry: { maxRetries: 1 } } }));
  page.nav("main").fire("click");
  page.byLabel("同一密钥重试次数").fire("input", "21");
  assert.match(page.field("同一密钥重试次数").textContent, /20/);
  page.byLabel("同一密钥重试次数").fire("input", "3");
  page.field("使用 Codex TLS 指纹").children.find(el => el.tag === "select").fire("change", "true");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.retry, { sameKeyRetries: 3, pool: { sameKeyRetries: 0 } });
  assert.equal(page.saved().providers.main.useCodexTls, true);
});

test("供应商代理可继承模板、填写认证地址并切换直连", async () => {
  const page = await loadPage(wrap({ ...base, proxy: { mode: "custom" } }, {
    defaultTemplate: { proxy: { mode: "custom", url: "http://template:7890" } },
  }));
  page.nav("main").fire("click");
  assert.match(page.field("使用代理").textContent, /直连.*系统代理.*Magpie 代理.*自定义 HTTP 代理/);
  page.byLabel("HTTP 代理地址").fire("input", "http://user:password@127.0.0.1:7891");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.proxy, { mode: "custom", url: "http://user:password@127.0.0.1:7891" });
  page.field("使用代理").children.find(el => el.tag === "select").fire("change", "direct");
  assert.equal(page.field("HTTP 代理地址"), undefined);
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.proxy.mode, "direct");
  for (const mode of ["system", "magpie"]) {
    page.field("使用代理").children.find(el => el.tag === "select").fire("change", mode);
    await page.roots.save.fire("click");
    assert.equal(page.saved().providers.main.proxy.mode, mode);
  }
});

test("代理配置的页面与服务校验一致", async () => {
  for (const proxy of [null, false, [], "direct", { mode: "bad" }, { mode: "custom" },
    { mode: "custom", url: "socks5://localhost:7890" }, { mode: "custom", url: "http://host/path" }]) {
    const options = wrap({ ...base, proxy });
    assert.ok(L.validateAll(options).some(error => error.field.startsWith("proxy")));
    assert.equal(await serverAccepts(options), false);
  }
  const options = wrap({ ...base, proxy: { mode: "custom" } }, { defaultTemplate: { proxy: { url: "http://localhost:7890" } } });
  assert.deepEqual(L.validateAll(options), []);
  assert.equal(await serverAccepts(options), true);
});

test("模型 ID 标签批量添加时去重并保持已有顺序", async () => {
  const page = await loadPage(wrap({ ...base, models: ["a", "b"] }));
  page.nav("main").fire("click");
  page.byLabel("模型 ID").fire("change", "a，c, d, c");
  page.byLabel("移除 模型 ID b").fire("click");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.models, ["a", "c", "d"]);
});

test("路由覆盖用表单编辑推理档位、模态和嵌套列表", async () => {
  const page = await loadPage({ ...wrap({ ...base, models: ["m"] }),
    takeoverRouting: { enabled: true, metadata: { m: { options: { items: [1, false] }, modalities: { output: ["text"] } } } },
  });
  page.nav("路由管理").fire("click");
  page.byLabel("m 元数据").fire("click");
  page.byLabel("m 输入模态 图片").fire("click");
  page.byLabel("m 输出模态 文本").fire("click");
  page.byLabel("m 输入模态").fire("change", "custom");
  page.byLabel("下移 m options.items.0").fire("click");
  page.byLabel("m variants 添加推理档位").fire("change", "high");
  page.byLabel("添加 m variants.high 字段").fire("click");
  page.byLabel("m variants.high.option").fire("input", "value");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().takeoverRouting.metadata.m, {
    modalities: { input: ["image", "custom"] }, options: { items: [false, 1] }, variants: { high: { option: "value" } },
  });
});

test("供应商请求页单独保存请求头和请求体策略，支持覆盖继承名单", async () => {
  const page = await loadPage(wrap(base, { defaultTemplate: { gateway: { body: { fields: ["debug"] } } } }));
  page.nav("main").fire("click");
  page.byLabel("请求头透传策略").fire("change", "permissive");
  assert.equal(page.byLabel("请求头透传策略字段"), undefined);
  page.byLabel("请求体透传策略").fire("change", "blacklist");
  page.byLabel("请求体透传策略字段").fire("change", "trace, internal");
  page.byLabel("移除 请求体透传策略字段 debug").fire("click");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.gateway, {
    headers: { mode: "permissive" }, body: { mode: "blacklist", fields: ["trace", "internal"] },
  });
});

test("Pi 模型目录缓存只在全局设置显示并保存到顶层", async () => {
  const page = await loadPage(wrap(base, { templates: { t: { modelCacheHours: 5 } } }));
  const label = "Pi 模型目录（小时）";
  for (const name of ["默认模板", "t", "main"]) {
    page.nav(name).fire("click");
    assert.ok(page.field("模型列表（小时）"));
    assert.equal(page.field(label), undefined);
  }
  page.nav("全局设置").fire("click");
  const input = page.field(label).children.find(el => el.tag === "input");
  input.fire("input", "8761");
  assert.match(page.field(label).textContent, /0–8760/);
  input.fire("input", "0");
  await page.roots.save.fire("click");
  assert.equal(page.saved().catalogCacheHours, 0);
});

test("请求记录保留时长在全局设置校验并保存到顶层", async () => {
  const page = await loadPage(wrap(base));
  page.nav("全局设置").fire("click");
  const label = "请求记录保留时长（小时）";
  const input = page.field(label).children.find(el => el.tag === "input");
  assert.equal(input.attrs.placeholder, "默认：1");
  input.fire("input", "0");
  assert.match(page.field(label).textContent, /1–8760/);
  input.fire("input", "3");
  await page.roots.save.fire("click");
  assert.equal(page.saved().requestHistoryHours, 3);
});

test("全局和模板显示公共配置并正确呈现继承值，供应商保留专属字段", async () => {
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, {
    defaultTemplate: { baseURL: "https://global.example/v1", maxMessages: 80, diagnostics: true, compactionTargetRatio: 0.7,
      responses: { enabled: false, timeoutMs: 9000 } },
    templates: { t: { maxMessages: 40 } },
  }));
  const select = (label: string) => page.all(page.field(label)).find((el) => el.tag === "select")!;
  const selected = (label: string) => select(label).children.find((option) => option.selected)!;
  const imageTool = "将用户图片转为工具结果";
  const checkFields = (provider: boolean) => {
    for (const label of ["消息数上限", "诊断日志", "消息超限后", "压缩超时（ms）"]) {
      assert.ok(page.field(label), `${label} 字段应出现`);
    }
    for (const label of ["启用", "显示名称", "Base URL", "API key / 账号池", "模型列表"]) {
      assert.equal(!!page.field(label), provider, `${label} 字段仅属于供应商表单`);
    }
    const openPanel = (title: string) => {
      const tab = page.all().find(el => el.attrs.role === "tab" && el.textContent === title)!;
      tab.fire("click");
      return page.all(page.all().find(el => el.attrs.id === tab.attrs["aria-controls"])!);
    };
    assert.ok(openPanel("请求").includes(page.field("诊断日志")));
    assert.ok(openPanel(provider ? "模型" : "基本").includes(page.field(imageTool)));
    assert.equal(page.field("状态目录"), undefined);
    assert.equal(page.field("图标 URL / 路径"), undefined, "供应商图标字段已移除");
  };
  page.nav("默认模板").fire("click");
  checkFields(false);
  assert.match(selected(imageTool).textContent, /关闭/);
  select(imageTool).fire("change", "true");
  assert.equal(page.field("消息数上限").children.find((el) => el.tag === "input").value, 80);
  page.nav("t").fire("click");
  checkFields(false);
  assert.equal(page.field("消息数上限").children.find((el) => el.tag === "input").value, 40);
  assert.equal(page.field("压缩目标比例").children.find((el) => el.tag === "input").attrs.placeholder, "继承：0.7");
  assert.equal(selected("诊断日志").textContent, "继承（开启）");
  assert.equal(selected(imageTool).textContent, "继承（开启）");
  assert.equal(page.byLabel("消息超限后").textContent, "继承（模型摘要、本地打包）");
  assert.equal(page.field("压缩超时（ms）").children.find((el) => el.tag === "input").attrs.placeholder, "继承：9000");
  page.nav("main").fire("click");
  checkFields(true);
  assert.equal(page.field("消息数上限").children.find((el) => el.tag === "input").attrs.placeholder, "继承：40", "供应商解析到所引用模板的有效继承值");
  assert.equal(page.field("压缩目标比例").children.find((el) => el.tag === "input").attrs.placeholder, "继承：0.7", "供应商同时继承全局未被模板覆盖的字段");
  select(imageTool).fire("change", "false");
  await page.roots.save.fire("click");
  assert.equal(page.saved().defaultTemplate.enableImageReadTool, true);
  assert.equal(page.saved().providers.main.enableImageReadTool, false);
  select(imageTool).fire("change", "");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main, "enableImageReadTool"), false);
  assert.equal(selected(imageTool).textContent, "继承（开启）");
});


test("打开配置页时恢复服务端保存的布局", async () => {
  const page = await loadPage({ providers: {} }, { overviewPage: true, loadResponse: Response.json({
    options: wrap({ ...base }), revision: "loaded", cardLayout: { provider: true, template: false },
  }) });
  page.nav("供应商").fire("click");
  assert.ok(page.document.querySelector(".entry-cards"));
  page.nav("模板").fire("click");
  assert.ok(page.document.querySelector(".entry-list"));
});

test("进入供应商页自动统计模型，卡片单独显示数量并同步模型页刷新结果", async () => {
  const calls: unknown[] = [];
  const page = await loadPage({
    providers: { main: { ...base }, manual: { ...base, templates: ["fixed"] }, off: { ...base, enabled: false } },
    templates: { fixed: { models: ["a"] } },
  }, { overviewPage: true, providerModels(body) {
    calls.push(body);
    return Response.json({ models: body.force ? { updated: {} } : { a: {}, b: {} } });
  } });
  await page.nav("供应商").fire("click");
  const row = (name: string) => page.document.querySelector('[data-entry="' + name + '"]')!;
  assert.match(row("main").textContent!, /2 个模型/);
  assert.match(row("manual").textContent!, /1 个模型/);
  await clickButton(page, "卡片");
  const count = () => row("main").querySelector(".entry-name [data-slot=badge]")?.textContent;
  assert.equal(count(), "2 个模型");
  assert.equal(row("main").querySelector(".entry-detail")?.textContent, "responses");
  await page.byLabel("编辑供应商 main")!.fire("click");
  await clickButton(page, "模型");
  await clickButton(page, "立即刷新");
  assert.equal(count(), "1 个模型");
  assert.equal(page.document.querySelector(".model-preview-list")?.textContent, "updated");
  const request = { providerId: "main", revision: "fixture-revision-0" };
  assert.deepEqual(calls, [request, { ...request, force: true }]);
  assert.equal(page.roots.save.disabled, true);
});

test("供应商与模板分别切换布局，排序可还原并随配置保存", async () => {
  const page = await loadPage({
    providers: { main: { ...base, templates: ["one", "2"] }, backup: { ...base } },
    templates: { one: {}, "2": {} },
  }, { overviewPage: true });
  const order = () => Array.from(page.document.querySelectorAll("[data-entry]"), (el) => el.getAttribute("data-entry"));
  async function moveFirst(name: string) {
    page.byLabel("调整顺序 " + name)!.el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    await page.settle();
  }
  page.nav("供应商").fire("click");
  clickButton(page, "卡片");
  assert.equal(page.roots.save.disabled, true);
  await moveFirst("main");
  clickButton(page, "列表");
  assert.deepEqual(order(), ["backup", "main"]);
  page.roots.revert.fire("click");
  assert.deepEqual(order(), ["main", "backup"]);
  await moveFirst("main");
  page.nav("模板").fire("click");
  clickButton(page, "卡片");
  await moveFirst("2");
  await page.roots.save.fire("click");
  assert.deepEqual(Object.keys(page.saved().providers), ["backup", "main"]);
  assert.deepEqual(page.saved().providers.main.templates, ["one", "2"]);
  page.nav("供应商").fire("click");
  assert.equal(page.document.querySelector('[aria-pressed="true"]')?.textContent, "列表");
  page.nav("模板").fire("click");
  assert.equal(page.document.querySelector('[aria-pressed="true"]')?.textContent, "卡片");
  assert.deepEqual(order(), ["one", "2"]);
  assert.deepEqual(page.requests.filter(r => r.action === "layout").map(r => r.body), [
    { kind: "provider", cards: true }, { kind: "provider", cards: false }, { kind: "template", cards: true },
  ]);
});

test("从列表打开编辑器，切换标签并关闭后保留草稿", async () => {
  const page = await loadPage(wrap({ ...base }), { overviewPage: true });
  page.nav("供应商").fire("click");
  assert.equal(page.document.querySelector("dialog"), null);
  page.byLabel("编辑供应商 main")!.fire("click");
  const panel = () => page.document.querySelector('dialog[open] [role="tabpanel"]:not([hidden])')!;
  assert.match(panel().textContent!, /供应商 ID/);
  const tab = page.all().find((el) => el.attrs.role === "tab" && el.textContent === "连接")!;
  tab.fire("click");
  assert.equal(panel().id, tab.attrs["aria-controls"]);
  dispatchSync(page.document.querySelector("dialog")!, "cancel");
  assert.equal(page.document.querySelector("dialog"), null);
  page.nav("模板").fire("click");
  clickButton(page, "新建模板");
  assert.match(panel().textContent!, /模板名称/);
  clickButton(page, "关闭");
  assert.ok(page.byLabel("编辑模板 template"));
});
test("供应商设置展示能力标记，移除立即生效并保持配置草稿", async () => {
  const record = { id: "a".repeat(64), capability: "websocket", supported: false, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, url: "https://upstream.example/v1/responses" };
  const requests: { url: string; body: unknown }[] = [];
  const page = await loadPage(wrap({ ...base }), {
    capabilities(url: string, init: RequestInit) {
      requests.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ capabilities: url.endsWith("/remove") ? [] : [record] });
    },
  });
  await page.settle();
  assert.match(page.roots.main.textContent, /暂不支持的能力/);
  assert.match(page.roots.main.textContent, /不支持/);
  assert.match(page.roots.main.textContent, /upstream.example/);
  const original = page.json();
  await page.byLabel("移除WebSocket能力标记")!.fire("click");
  await page.settle();
  assert.deepEqual(requests.at(-1), { url: "api/capabilities/remove", body: { providerId: "main", capabilityId: record.id } });
  assert.match(page.roots.main.textContent, /暂无能力标记/);
  assert.match(page.roots.main.textContent, /下次请求将正常尝试/);
  assert.deepEqual(page.json(), original);
});

test("WebSocket 传输开关仅对 responses 供应商可用，保存后不再提示已停用", async () => {
  const page = await loadPage(wrap({ ...base, enableWebSocket: true }));
  assert.equal(page.all(page.field("WebSocket 传输")!).find((el) => el.tag === "select")!.children.find((option) => option.selected)!.textContent, "开启");
  assert.doesNotMatch(page.roots.main.textContent, /已停用/);
  const newPage = await loadPage(wrap({ ...base }));
  assert.equal(newPage.all(newPage.field("WebSocket 传输")!).find((el) => el.tag === "select")!.children.find((option) => option.selected)!.textContent, "继承（关闭）");
  const chat = await loadPage(wrap({ ...base, protocol: "chat" }));
  assert.equal(chat.field("WebSocket 传输")!.className.includes("disabled"), true);
});

test("余额样式 UI 支持全局、模板、供应商继承/覆盖/重置并保存预设", async () => {
  const defaultPage = await loadPage(wrap({ ...base }));
  assert.equal(defaultPage.byLabel("余额显示").children.find((option) => option.selected).textContent, "继承（OpenAI style）");

  const page = await loadPage(wrap({ ...base, templates: ["t"] }, {
    defaultTemplate: { balance: "openai" }, templates: { t: { balance: "sub2api" } },
  }));
  const selected = (select: ReturnType<typeof page.byLabel>) => select.children.find((option) => option.selected);
  const select = () => page.byLabel("余额显示");
  assert.equal(selected(select()).value, "", "供应商使用继承项而不是写入模板值");
  assert.equal(selected(select()).textContent, "继承（Sub2API style）", "供应商继承模板值");
  assert.deepEqual(select().children.slice(1).map((option) => option.textContent), ["不获取", "预设", "自定义"]);

  select().fire("change", "preset");
  assert.deepEqual(page.byLabel("余额预设").children.map(option => option.value), [...balancePresets.keys()]);
  assert.equal(selected(page.byLabel("余额预设")).value, "sub2api");
  page.byLabel("余额预设").fire("change", "newapi");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.balance, { type: "preset", preset: "newapi" });
  page.field("余额显示").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(selected(select()).value, "", "供应商重置后恢复模板继承");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main, "balance"), false);

  page.nav("t").fire("click");
  assert.equal(selected(page.byLabel("余额预设")).value, "sub2api");
  page.byLabel("余额预设").fire("change", "newapi");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().templates.t.balance, { type: "preset", preset: "newapi" });
  page.nav("main").fire("click");
  assert.equal(selected(select()).textContent, "继承（NewAPI style）");
  page.nav("t").fire("click");
  assert.equal(selected(page.byLabel("余额预设")).value, "newapi");
  page.field("余额显示").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(selected(select()).value, "");
  assert.equal(selected(select()).textContent, "继承（OpenAI style）", "模板界面继承全局值");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().templates.t, "balance"), false);

  page.nav("默认模板").fire("click");
  assert.equal(selected(page.byLabel("余额预设")).value, "openai");
  page.byLabel("余额预设").fire("change", "newapi");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().defaultTemplate.balance, { type: "preset", preset: "newapi" });
  page.nav("t").fire("click");
  assert.equal(selected(select()).textContent, "继承（NewAPI style）");
  page.nav("main").fire("click");
  assert.equal(selected(select()).textContent, "继承（NewAPI style）", "供应商继承模板和全局更新后的配置");
});

test("自定义余额查询在模板上编辑，供应商可以单独覆盖为预设", async () => {
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, { templates: { t: {} } }));
  page.nav("t").fire("click");
  page.byLabel("余额显示").fire("change", "custom");
  page.byLabel("余额查询代码").fire("input", "return 42;");
  page.nav("main").fire("click");
  assert.equal(page.byLabel("余额显示").children.find(option => option.selected).textContent, "继承（自定义）");
  page.byLabel("余额显示").fire("change", "preset");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().templates.t.balance, { type: "code", source: "return 42;" });
  assert.deepEqual(page.saved().providers.main.balance, { type: "preset", preset: "openai" });
});

test("旧余额布尔值显示等效选项且未编辑保存时保留原值", async () => {
  const enabled = await loadPage(wrap({ ...base, balance: true }));
  const selectedEnabled = enabled.byLabel("余额显示").children.find((option) => option.selected);
  assert.equal(selectedEnabled.value, "preset");
  await enabled.roots.save.fire("click");
  assert.equal(enabled.saved().providers.main.balance, true, "未编辑时不迁移旧值");
  enabled.byLabel("余额预设").fire("change", "sub2api");
  await enabled.roots.save.fire("click");
  assert.deepEqual(enabled.saved().providers.main.balance, { type: "preset", preset: "sub2api" });

  const disabled = await loadPage(wrap({ ...base, balance: false }));
  assert.equal(disabled.byLabel("余额显示").children.find((option) => option.selected).value, "none");
  await disabled.roots.save.fire("click");
  assert.equal(disabled.saved().providers.main.balance, false, "旧 false 显示为不获取但保留原值");
});

test("无效余额配置保持可见并阻止保存", async () => {
  const page = await loadPage(wrap({ ...base, balance: "unknown-style" }));
  const selector = page.byLabel("余额显示");
  assert.equal(selector.children.find((option) => option.selected).value, "__invalid_balance__");
  assert.match(selector.children.find((option) => option.selected).textContent, /unknown-style/);
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  assert.ok(page.roots.status.textContent.includes([...balancePresets.keys(), "none"].join("、") + " 或布尔值"));
});

 test("旧版签到凭据迁移按钮会绑定各账号凭据并自动保存", async () => {
  const page = await loadPage(wrap({ ...base, key: ["key-one", "key-two"], checkin: {
    type: "preset", preset: "xingchi", credentials: ["refresh-one", "refresh-two"],
  } }));
  assert.equal(page.roots.migrate.hidden, false);
  await page.roots.migrate.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [
    { key: "key-one", cred: "refresh-one" }, { key: "key-two", cred: "refresh-two" },
  ]);
  assert.deepEqual(page.saved().providers.main.checkin, { type: "preset", preset: "xingchi" });
  assert.equal(Object.hasOwn(page.saved().providers.main.checkin, "credentials"), false);
  assert.equal(page.roots.migrate.hidden, true);
  assert.match(page.roots.status.textContent, /已保存/);
});

test("签到凭据数量不匹配时迁移按钮不保存配置", async () => {
  const page = await loadPage(wrap({ ...base, key: ["key-one", "key-two"], checkin: {
    type: "preset", preset: "xingchi", credentials: ["only-one", "too-many", "extra"],
  } }));
  await page.roots.migrate.fire("click");
  assert.equal(page.saved(), undefined);
  assert.match(page.roots.status.textContent, /数量必须为 1 或与 API key 账号数量一致/);
});

test("签到选择器列出全部服务端预设，切换时更新说明和账号凭据", async () => {
  const page = await loadPage(wrap({ ...base }));
  page.byLabel("签到方式").fire("change", "preset");
  const options = page.byLabel("签到预设").children;
  assert.deepEqual(options.map((option) => option.value), [...presets.keys()]);
  assert.equal(options.find((option) => option.selected).value, CheckinPresets.find(preset => preset.default).id);
  for (const preset of globalThis.CheckinPresets) {
    page.byLabel("签到预设").fire("change", preset.id);
    assert.ok(page.field("签到预设").textContent.includes(preset.ui.hint), preset.id);
    if (preset.credential.mode === "token") {
      assert.equal(page.byLabel("账号 1 cred").attrs.placeholder, preset.credential.placeholder, preset.id);
      assert.ok(page.roots.main.textContent.includes(`cred 填写${preset.credential.label}。`), preset.id);
    } else {
      assert.ok(page.byLabel("账号 1 cred 用户名") && page.byLabel("账号 1 cred 登录口令"), preset.id);
    }
    if (preset.credential.hint) assert.ok(page.roots.main.textContent.includes(preset.credential.hint), preset.id);
  }
});

test("12ZX 维持余额支持输入、校验和清空", async () => {
  const page = await loadPage(wrap({ ...base, baseURL: "https://api.12zx.net/v1", checkin: { type: "preset", preset: "12zx" } }));
  page.byLabel("维持余额（$）").fire("input", "-1");
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  page.byLabel("维持余额（$）").fire("input", "20.5");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.checkin.targetBalance, 20.5);
  page.byLabel("维持余额（$）").fire("input", "");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main.checkin, "targetBalance"), false);
});

test("未知签到预设不套用默认说明或静默改写，选择有效预设后才能保存", async () => {
  const page = await loadPage(wrap({ ...base, checkin: { type: "preset", preset: "__proto__" } }));
  const selected = page.byLabel("签到预设").children.find((option) => option.selected);
  assert.equal(selected.value, "__proto__");
  assert.equal(selected.textContent, "请选择有效预设");
  assert.ok(!page.field("签到预设").textContent.includes(L.PRESETS.get("xingchi").ui.hint));
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  page.byLabel("签到预设").fire("change", "zenshi");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.checkin.preset, "zenshi");
});

test("账号卡片的 cred 与 balance_key 随签到预设和余额方式切换填写方式", async () => {
  const page = await loadPage(wrap({ ...base, key: [{ key: "k1" }, { id: "pool", keys: ["k2"] }] }));
  const labels = () => page.all().map((el) => el.attrs["aria-label"]).filter(Boolean);
  assert.ok(!labels().includes("账号 1 cred"), "未启用签到时不显示 cred");
  assert.ok(labels().includes("账号 1 balance_key"), "默认 OpenAI style 的 balance_key 可选");
  assert.ok(!labels().includes("账号 1 balance_key 用户 ID"), "OpenAI style 不显示用户 ID");
  assert.match(page.roots.main.textContent, /未启用，无需填写 cred/);

  page.byLabel("签到方式").fire("change", "preset");
  assert.match(page.roots.main.textContent, /cred 填写网页 refresh token/);
  assert.ok(labels().includes("账号 1 cred") && labels().includes("账号 2 池密钥 1 cred"));
  assert.ok(!labels().includes("账号 2 balance_key"), "账号池仅在池成员编辑余额令牌");
  assert.ok(!labels().includes("账号 1 cred 格式"), "令牌类预设没有格式选择");

  page.byLabel("签到预设").fire("change", "agentrouter-account");
  assert.ok(labels().includes("账号 1 cred 用户名") && labels().includes("账号 1 cred 登录口令"), "账号登录预设直接显示用户名与口令");
  page.byLabel("账号 1 cred 用户名").fire("input", "alice");
  page.byLabel("账号 1 cred 登录口令").fire("input", "pw");
  page.byLabel("余额显示").fire("change", "preset");
  page.byLabel("余额预设").fire("change", "newapi");
  assert.ok(labels().includes("账号 1 balance_key 用户 ID"), "NewAPI style 显示令牌与用户 ID");
  page.byLabel("账号 1 balance_key").fire("input", "tok");
  page.byLabel("账号 1 balance_key 用户 ID").fire("input", "7");
  page.byLabel("余额显示").fire("change", "none");
  assert.ok(labels().includes("账号 1 balance_key"), "已有值仍可见以便清除");
  assert.ok(!labels().includes("账号 2 池密钥 1 balance_key"), "无值时不显示");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key[0], { key: "k1", cred: JSON.stringify({ username: "alice", secret: "pw" }), balance_key: JSON.stringify({ key: "tok", user_id: "7" }) });
});

test("AnyRouter 池内余额令牌与池账号的签到登录凭据独立保存", async () => {
  const page = await loadPage(wrap({ baseURL: "https://anyrouter.top/", key: { keys: ["a", "b"] } }));
  page.byLabel("余额显示").fire("change", "preset");
  page.byLabel("余额预设").fire("change", "anyrouter");
  assert.equal(page.byLabel("账号 1 cred 用户名"), undefined);
  page.byLabel("账号 1 池密钥 1 balance_key").fire("input", "system");
  page.byLabel("账号 1 池密钥 1 balance_key 用户 ID").fire("input", "42");
  await page.roots.save.fire("click");
  const saved = page.saved().providers.main;
  assert.deepEqual(saved.balance, { type: "preset", preset: "anyrouter" });
  assert.equal(saved.checkin, undefined);
  assert.deepEqual(saved.key, { keys: [{ key: "a", balance_key: JSON.stringify({ key: "system", user_id: "42" }) }, "b"] });
  page.byLabel("签到方式").fire("change", "preset");
  page.byLabel("签到预设").fire("change", "anyrouter");
  assert.equal(page.byLabel("账号 1 池密钥 1 cred 用户名"), undefined);
  page.byLabel("账号 1 cred 用户名").fire("input", "alice");
  assert.equal(page.byLabel("账号 1 cred 登录口令").attrs.type, "password");
  page.byLabel("账号 1 cred 登录口令").fire("input", "fixture");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.checkin.preset, "anyrouter");
  assert.deepEqual(page.saved().providers.main.key, { ...saved.key, cred: JSON.stringify({ username: "alice", secret: "fixture" }) });
  assert.equal(await serverAccepts(page.saved()), true);
});

test("AnyRouter 继承配置校验首个地址，仅签到预设校验登录凭据", async () => {
  const cred = JSON.stringify({ username: "user", secret: "fixture" });
  const provider = { baseURL: ["https://anyrouter.top/v1", base.baseURL], key: { key: "k", cred }, templates: ["t"] };
  for (const [change, valid] of [[{}, true], [{ baseURL: "https://anyrouter.top.example/v1" }, false],
    [{ baseURL: "http://anyrouter.top/v1" }, false], [{ key: [provider.key, "missing"] }, true],
    [{ key: { key: "k", cred: "not-json" } }, true], [{ checkin: { type: "preset", preset: "agentrouter-account" } }, true],
    [{ key: { key: "k", cred: "not-json" }, checkin: { type: "preset", preset: "anyrouter" } }, false]] as const) {
    const options = wrap({ ...provider, ...change }, { templates: { t: { balance: "anyrouter" } } });
    assert.equal(L.validateAll(options).length === 0, valid);
    assert.equal(await serverAccepts(options), valid);
  }
});

test("签到 UI 使用每个 API key 绑定的 cred，不提供独立签到凭据字段", async () => {
  const page = await loadPage(wrap({ ...base, key: { key: "api-key", cred: "account-refresh" }, checkin: { type: "preset", preset: "xingchi" } }));
  assert.equal(page.byLabel("签到凭据（credential）"), undefined);
  assert.match(page.roots.main.textContent, /账号或池外层填写非空 cred 即参与签到/);
  assert.equal(page.byLabel("账号 1 API key").value, "api-key");
  assert.equal(page.byLabel("账号 1 cred").value, "account-refresh");
  assert.match(page.roots.main.textContent, /Xingchi/);
  page.byLabel("签到方式").fire("change", "custom");
  page.byLabel("自定义方式").fire("change", "code");
  page.byLabel("异步函数体（source）").fire("input", 'return { outcome: "done" };');
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "code", preset: "xingchi", source: 'return { outcome: "done" };' });
  assert.deepEqual(L.validateAll(page.saved()), []);
});

test("签到请求头可编辑并通过生成 UA 按钮更新或新增 User-Agent", async () => {
  const page = await loadPage(wrap({
    ...base,
    key: { key: "api-key", cred: JSON.stringify({ username: "alice", secret: "fixture" }) },
    checkin: { type: "preset", preset: "agentrouter-account", headers: { "user-agent": "configured-agent", "x-extra": "keep" } },
  }));
  const headersField = () => page.field("签到请求头");
  const generateButton = () => page.all(headersField()).find((el) => el.tag === "button" && el.textContent === "生成 UA");
  const inputValues = () => page.all(headersField()).filter((el) => el.tag === "input").map((el) => el.value);
  const pattern = /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/;

  assert.ok(headersField());
  assert.deepEqual(inputValues(), ["user-agent", "configured-agent", "x-extra", "keep"]);
  await generateButton()!.fire("click");
  const updated = inputValues();
  assert.equal(updated[0], "user-agent");
  assert.match(updated[1], pattern);
  assert.notEqual(updated[1], "configured-agent");
  assert.equal(updated[2], "x-extra");
  assert.equal(updated[3], "keep");

  const reset = page.all(headersField()).find((el) => el.tag === "button" && el.textContent === "重置");
  assert.ok(reset);
  await reset!.fire("click");
  assert.deepEqual(inputValues(), []);
  await generateButton()!.fire("click");
  const created = inputValues();
  assert.equal(created[0], "User-Agent");
  assert.match(created[1], pattern);
  assert.equal(page.roots.save.disabled, false);
  await page.roots.save.fire("click");
  assert.equal(page.requests.filter((request) => request.action === "set").length, 1);
  assert.deepEqual(L.validateAll(page.saved()), []);
  assert.deepEqual(page.saved().providers.main.checkin.headers, { "User-Agent": created[1] });
});

test("生成 UA 只写入供应商自身签到请求头并保留继承项", async () => {
  const page = await loadPage(wrap({
    ...base,
    key: { key: "api-key", cred: JSON.stringify({ username: "alice", secret: "fixture" }) },
  }, {
    defaultTemplate: { checkin: { type: "preset", preset: "agentrouter-account", headers: { "user-agent": "global-agent", "x-global": "keep" } } },
  }));
  const headersField = () => page.field("签到请求头");
  const inputValues = () => page.all(headersField()).filter((el) => el.tag === "input").map((el) => el.value);
  assert.deepEqual(inputValues(), ["user-agent", "global-agent", "x-global", "keep"]);
  const generate = page.all(headersField()).find((el) => el.tag === "button" && el.textContent === "生成 UA");
  assert.ok(generate);
  await generate!.fire("click");
  const values = inputValues();
  assert.equal(values[0], "user-agent");
  assert.match(values[1], /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/);
  assert.notEqual(values[1], "global-agent");
  assert.equal(values[2], "x-global");
  assert.equal(values[3], "keep");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { headers: { "user-agent": values[1] } });
  assert.deepEqual(page.saved().defaultTemplate.checkin.headers, { "user-agent": "global-agent", "x-global": "keep" });
  assert.deepEqual(L.validateAll(page.saved()), []);
});

 test("上传签到模块只读文件文本，保存代码并对源码转义高亮", async () => {
  const page = await loadPage(wrap({ ...base }));
  page.byLabel("签到方式").fire("change", "custom");
  const source = "// <img src=x>\nexport default async function(ctx) { return { outcome: 'done' }; }";
  const input = page.byLabel("上传签到文件");
  input.files = [{ name: "checkin.MJS", size: source.length, text: async () => `﻿${source}` }];
  await input.fire("change");
  assert.equal(page.byLabel("模块代码（source）").value, source);
  assert.equal(page.byLabel("自定义方式").children.find((option) => option.selected).value, "upload");
  const pre = page.byLabel("模块代码（source）").parentElement.children.find((child) => child.tag === "pre");
  assert.ok(pre.innerHTML.includes('<span class="tk-comment">// &lt;img src=x&gt;</span>'));
  assert.doesNotMatch(pre.innerHTML, /<img src=x>/);
  assert.equal(page.all().some((el) => el.tag === "img"), false, "签到源码不创建 HTML 节点");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "upload", source });
});

test("刷新令牌空字符串覆盖继承，嵌套重置恢复继承，草稿按图层隔离", async () => {
  const global = { checkin: { type: "code", source: "return {};", refreshToken: "global-refresh-token" } };
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, { defaultTemplate: global, templates: { t: {} } }));
  page.nav("t").fire("click");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  page.byLabel("刷新令牌（refreshToken）").fire("input", "template-refresh-token");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().templates.t.checkin, { refreshToken: "template-refresh-token" }, "局部图层只保存刷新令牌");
  page.byLabel("签到方式").fire("change", "custom");
  page.byLabel("自定义方式").fire("change", "code");
  page.byLabel("异步函数体（source）").fire("input", "return { outcome: 'done' };");
  page.byLabel("刷新令牌（refreshToken）").fire("input", "");
  await page.roots.save.fire("click");
  assert.equal(page.saved().templates.t.checkin.refreshToken, "", "空字符串不删除，防止脚本获得继承的刷新令牌");
  assert.equal(L.mergedFor(page.saved(), page.saved().providers.main).checkin.refreshToken, "");
  page.field("刷新令牌（refreshToken）").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().templates.t.checkin, "refreshToken"), false);
  page.byLabel("签到方式").fire("change", "disabled");
  page.nav("默认模板").fire("click");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  page.nav("t").fire("click");
  page.byLabel("签到方式").fire("change", "custom");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  page.byLabel("签到方式").fire("change", "custom");
  await page.roots.save.fire("click");
  assert.equal(page.saved().templates.t.checkin.refreshToken, global.checkin.refreshToken);
  assert.equal(page.saved().defaultTemplate.checkin.refreshToken, global.checkin.refreshToken);
  page.nav("main").fire("click");
  page.byLabel("刷新令牌（refreshToken）").fire("input", "provider-refresh-token");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { refreshToken: "provider-refresh-token" });
  assert.equal(page.saved().templates.t.checkin.refreshToken, global.checkin.refreshToken, "供应商输入不修改模板");
  page.byLabel("刷新令牌（refreshToken）").fire("input", "");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.checkin.refreshToken, "", "自定义签到允许显式清空继承刷新令牌");
  page.field("刷新令牌（refreshToken）").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main, "checkin"), false);
});

test("全局与模板签到编辑器可用，超时 0 阻止保存，重置嵌套字段恢复全局继承", async () => {
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, {
    defaultTemplate: { checkin: { type: "upload", source: "export default async function(ctx) { return {}; }", timeoutMs: 15000 } }, templates: { t: {} },
  }));
  page.nav("默认模板").fire("click");
  assert.equal(page.byLabel("模块代码（source）").value, "export default async function(ctx) { return {}; }");
  page.nav("t").fire("click");
  assert.equal(page.byLabel("模块代码（source）").value, "export default async function(ctx) { return {}; }");
  page.byLabel("签到方式").fire("change", "custom");
  page.byLabel("自定义方式").fire("change", "code");
  page.byLabel("异步函数体（source）").fire("input", "return { outcome: \"done\" };");
  page.field("签到超时（ms）").children.find((el) => el.tag === "input").fire("input", "0");
  assert.match(page.field("签到超时（ms）").textContent, /至少 100/);
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  assert.match(page.roots.status.textContent, /无法保存/);
  page.field("签到超时（ms）").children[0].children.find((el) => el.tag === "button").fire("click");
  page.field("异步函数体（source）").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(page.byLabel("异步函数体（source）").value, "export default async function(ctx) { return {}; }");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().templates.t.checkin, { type: "code" });
  assert.deepEqual(L.validateAll(page.saved()), []);
});

const clickButton = (page: Awaited<ReturnType<typeof loadPage>>, text: string) => {
  const button = page.all().find((el) => el.tag === "button" && el.textContent === text);
  assert.ok(button, `找不到按钮：${text}`);
  return button.fire("click");
};

test("Telegram 账号共用应用凭据，编辑、撤销和确认删除与 JSON 往返不改 cred", async () => {
  const options = wrap({ ...base, key: { key: "k", cred: "personal" } }, { templates: { t: {} } });
  const page = await loadPage(options);
  assert.ok(page.nav("Telegram 账号"));
  assert.equal(page.field("应用凭据与账号"), undefined, "默认模板页不再包含 Telegram Accounts");
  page.nav("t").fire("click");
  assert.equal(page.field("应用凭据与账号"), undefined);
  page.nav("Telegram 账号").fire("click");
  assert.ok(page.field("应用凭据与账号"));
  assert.equal(page.byLabel("API ID"), undefined);
  clickButton(page, "添加 Telegram 账号");
  assert.match(page.roots.main.textContent, /请先保存配置/);
  assert.equal(page.all().find((el) => el.tag === "button" && el.textContent === "扫码登录").disabled, true);
  page.byLabel("API ID").fire("input", String(telegramAccounts.apiId));
  assert.equal(page.byLabel("API Hash").attrs.type, "password");
  page.byLabel("API Hash").fire("input", telegramAccounts.apiHash);
  page.byLabel("Telegram 账号 1 ID").fire("input", "personal");
  clickButton(page, "添加 Telegram 账号");
  assert.equal(page.all().filter((el) => el.attrs["aria-label"] === "API Hash").length, 1);
  page.byLabel("Telegram 账号 2 ID").fire("input", "personal");
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  page.byLabel("Telegram 账号 2 ID").fire("input", "work");
  const expected = { ...options, telegramAccounts };
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), expected);
  page.nav("Telegram 账号").fire("click");
  page.byLabel("Telegram 账号 1 ID").fire("input", "renamed");
  await page.roots.revert.fire("click");
  assert.equal(page.byLabel("Telegram 账号 1 ID").value, "personal");
  page.byLabel("Telegram 账号 1 ID").fire("input", "other");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().telegramAccounts.accounts, ["other", "work"]);
  assert.equal(page.saved().providers.main.key.cred, "personal");
  for (const count of [2, 1]) {
    clickButton(page, "移除账号");
    assert.ok(page.byLabel(`Telegram 账号 ${count} ID`));
    clickButton(page, "再点一次确认");
  }
  assert.equal(page.byLabel("API Hash"), undefined);
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), options);
});

 test("运行参数保存不联系宿主；结构保存只同步当前宿主，standalone 提示手动重载", async () => {
  for (const [registrationChanged, reloaded] of [[false, true], [true, true], [true, false]]) {
    let reloads = 0;
    const page = await loadPage(wrap(base), { registrationChanged,
      AutocompactHost: { async reload() { reloads++; return reloaded; } } });
    page.field("显示名称").children.find(el => el.tag === "input").fire("input", "new name");
    await page.roots.save.fire("click");
    assert.equal(reloads, registrationChanged ? 1 : 0);
    assert.match(page.roots.status.textContent, registrationChanged ? reloaded ? /当前 Magpie 已同步/ : /请手动重新加载 Magpie/ : /服务已保存并即时应用/);
    assert.equal(page.roots.save.disabled, true);
    assert.equal(page.roots.revert.disabled, true);
  }
});

 test("结构保存先提交 baseline 和 revision；失败保留同步重试，忽略 JSON 草稿且不重复保存", async () => {
  const gate = Promise.withResolvers<boolean>();
  let reloads = 0;
  const page = await loadPage(wrap(base), { registrationChanged: true,
    AutocompactHost: { reload() { return ++reloads === 1 ? gate.promise : Promise.resolve(true); } } });
  const name = () => page.field("显示名称").children.find(el => el.tag === "input");
  name().fire("input", "saved registration");
  const save = page.roots.save.fire("click");
  await nextTurn();
  assert.equal(reloads, 1);
  assert.equal(page.saved().providers.main.name, "saved registration");
  assert.equal(page.roots.revert.disabled, true, "saved baseline is already committed while host sync is pending");
  page.nav("导入/导出").fire("click");
  await page.importFile("{invalid draft");
  gate.reject(new Error("host rejected"));
  await save;
  assert.equal(page.roots.save.textContent, "重试宿主同步");
  assert.equal(page.roots.save.disabled, false);
  assert.match(page.roots.status.textContent, /服务已保存.*宿主同步失败/);
  await page.roots.save.fire("click");
  assert.equal(reloads, 2);
  assert.equal(page.requests.filter(request => request.action === "set").length, 1);
  assert.equal(page.roots.save.textContent, "保存");
  await page.importFile(JSON.stringify(wrap({ ...base, name: "second save" })));
  await page.roots.save.fire("click");
  assert.deepEqual(page.requests.filter(request => request.action === "set").map(request => request.body.revision), ["fixture-revision-0", "fixture-revision-1"]);
});

 test("还原草稿不清除待同步状态，重试仅同步已保存配置", async () => {
  let reloads = 0;
  const page = await loadPage(wrap(base), { registrationChanged: true,
    AutocompactHost: { async reload() { if (++reloads === 1) throw new Error("offline"); return true; } } });
  const name = () => page.field("显示名称").children.find(el => el.tag === "input");
  name().fire("input", "saved");
  await page.roots.save.fire("click");
  name().fire("input", "discarded draft");
  await page.roots.revert.fire("click");
  assert.equal(name().value, "saved");
  assert.equal(page.roots.save.textContent, "重试宿主同步");
  assert.equal(page.roots.save.disabled, false);
  await page.roots.save.fire("click");
  assert.equal(reloads, 2);
  assert.equal(page.requests.filter(request => request.action === "set").length, 1);
  assert.equal(page.roots.save.disabled, true);
});

// vue-echarts 渲染为 canvas：图表包装元素保留最近一次传给 VChart 的 option，供断言折线数据。
function chartOption(chart: { el: Element } | undefined) {
  return (chart?.el as unknown as { __chartOption?: { series: { data: number[]; name: string }[]; xAxis: { data: string[] } } } | undefined)?.__chartOption;
}

test("概览默认显示30天双折线并补齐零值桶和坐标刻度", async () => {
  const page = await loadPage(wrap(base), { overviewPage: true, fetch(url: string) {
    if (url === "api/overview") {
      const bucketMs = 30 * 60 * 1000, current = Math.floor(Date.now() / bucketMs) * bucketMs;
      return Response.json({ accounts: [{ providerId: "main", providerName: "Main", keyId: "key-1", accountName: "账号一",
      history: [{ at: current - 2 * bucketMs, successCount: 2, failureCount: 0 }, { at: current - bucketMs, successCount: 0, failureCount: 1 }, { at: current, successCount: 3, failureCount: 2 }],
      checkin: { enabled: false, eligible: false }, usage: { windows: [] } }] });
    }
    throw new Error(`unexpected request: ${url}`);
  } });
  await nextTurn();
  const chart = page.all().find(el => el.className === "health-chart");
  assert.equal(chart?.attrs["aria-label"], "近30天（每点1天）：成功 5 次，失败 3 次");
  const option = chartOption(chart);
  assert.equal(option?.series[0].data.length, 30);
  assert.equal(option?.series[0].data[0], 0, "空桶按零值绘制");
  assert.equal(option?.series[1].data.length, 30);
  assert.deepEqual(option?.series.map((series) => series.name), ["成功", "失败"]);
  assert.equal(option?.xAxis.data.length, 30, "横轴补齐全部日期");
  assert.ok(page.all().some(el => el.className === "health-legend" && el.textContent === "成功 5失败 3"));
  const ranges = page.all().find(el => el.attrs["aria-label"] === "请求统计时间范围");
  assert.deepEqual(ranges?.children.map(el => [el.textContent, el.attrs["aria-pressed"]]), [["24h", "false"], ["7天", "false"], ["30天", "true"]]);
});

test("概览恢复24h至当前半小时，切换7天按本地日期汇总并自动保存", async () => {
  const now = new Date(2026, 0, 2, 9, 43).getTime();
  const history = [[1, 9, 30], [1, 10, 0], [1, 23, 30], [2, 0, 0], [2, 9, 30], [2, 10, 0]].map(([day, hour, minute]) => ({
    at: new Date(2026, 0, day, hour, minute).getTime(), successCount: 1, failureCount: 2,
  }));
  const page = await loadPage(wrap(base), { overviewPage: true, Date: { now: () => now },
    loadResponse: Response.json({ options: wrap(base), revision: "loaded", overviewRange: "24h" }),
    fetch(url: string) {
      if (url === "api/overview") return Response.json({ accounts: [{ providerId: "main", keyId: "key-1", history }] });
      throw new Error(`unexpected request: ${url}`);
    },
  });
  await nextTurn();
  const ranges = () => page.all().find(el => el.attrs["aria-label"] === "请求统计时间范围");

  let chart = page.all().find(el => el.className === "health-chart");
  assert.equal(chart?.attrs["aria-label"], "近24小时（每点30分钟）：成功 4 次，失败 8 次");
  const axis = chartOption(chart)?.xAxis.data;
  assert.equal(axis?.length, 48);
  assert.equal(axis?.[0], "10:00");
  assert.equal(axis?.at(-1), "09:30");
  assert.equal(ranges()?.children[0].attrs["aria-pressed"], "true");
  await ranges()?.children[1].fire("click");
  await nextTurn();
  chart = page.all().find(el => el.className === "health-chart");
  assert.equal(chart?.attrs["aria-label"], "近7天（每点1天）：成功 5 次，失败 10 次");
  assert.deepEqual(chartOption(chart)?.series[1].data, [0, 0, 0, 0, 0, 6, 4]);
  assert.deepEqual(page.requests.at(-1), { action: "layout", body: { overviewRange: "7d" } });
});
test("概览对余额错误提供脱敏完整响应的展开模态窗", async () => {
  const content = "{\"error\":\"余额不足\"}";
  const page = await loadPage(wrap(base), { overviewPage: true, fetch(url: string) {
    if (url === "api/overview") return Response.json({ accounts: [{ providerId: "main", providerName: "Main", keyId: "pool~0", accountName: "子 key 1", checkin: { enabled: false, eligible: false }, usage: { windows: [{ name: "余额（部分）", balance: 3 }], results: [{ id: "key-1", error: { message: "HTTP 403: 权限不足", responseContent: content } }] } }] });
    throw new Error(`unexpected request: ${url}`);
  } });
  await nextTurn();
  assert.match(page.roots.main.textContent, /HTTP 403: 权限不足/);
  assert.match(page.roots.main.textContent, /展开详情/);
  const expand = page.all().find(el => el.className.includes("overview-error-expand"));
  assert.ok(expand);
  expand.fire("click");
  const dialog = page.all().find(el => el.tag === "dialog");
  assert.equal(dialog?.open, true);
  assert.equal(dialog?.children[1]?.textContent, content);
});

test("余额小标题旁的刷新图标仅刷新所选账号", async () => {
  const requests: { url: string; body: unknown }[] = [];
  const page = await loadPage(wrap(base), { overviewPage: true, fetch(url: string, init: RequestInit = {}) {
    requests.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (url === "api/overview") return Response.json({ accounts: [
      { providerId: "main", providerName: "Main", keyId: "key-1", accountName: "账号一", checkin: { enabled: false, eligible: false }, usage: { windows: [{ name: "额度", balance: "1" }] } },
      { providerId: "main", providerName: "Main", keyId: "key-2", accountName: "账号二", checkin: { enabled: false, eligible: false }, usage: { windows: [{ name: "额度", balance: "保持" }] } },
    ] });
    if (url === "api/usage/refresh") return Response.json({ windows: [{ name: "额度", balance: "2" }] });
    throw new Error(`unexpected request: ${url}`);
  } });
  await nextTurn();
  assert.match(page.roots.main.textContent, /额度: 1/);
  const refresh = page.byLabel("刷新 账号一 余额");
  assert.ok(refresh?.children.find((child) => child.tag === "svg"), "刷新按钮带刷新图标");
  await refresh?.fire("click");
  assert.deepEqual(requests.at(-1), { url: "api/usage/refresh", body: { revision: "fixture-revision-0", providerId: "main", keyId: "key-1" } });
  assert.match(page.roots.main.textContent, /额度: 2/);
  assert.match(page.roots.main.textContent, /额度: 保持/);
});

 test("概览不把未查询误报为未签到", async () => {
  const page = await loadPage(wrap(base), { overviewPage: true, fetch(url: string) {
    if (url === "api/overview") return Response.json({ accounts: [{ providerId: "main", providerName: "Main", keyId: "key-1", accountName: "账号一", checkin: { enabled: true, eligible: true }, usage: { windows: [] } }] });
    throw new Error(`unexpected request: ${url}`);
  } });
  await nextTurn();
  assert.match(page.roots.main.textContent, /尚未查询签到状态/);
  assert.doesNotMatch(page.roots.main.textContent, /尚未签到/);
  const checkedPage = await loadPage(wrap(base), { overviewPage: true, fetch(url: string) {
    if (url === "api/overview") return Response.json({ accounts: [{ providerId: "main", providerName: "Main", keyId: "key-1", accountName: "账号一", checkin: { enabled: true, eligible: true, result: { outcome: "done", message: "今天已签到" } }, usage: { windows: [] } }] });
    throw new Error(`unexpected request: ${url}`);
  } });
  await nextTurn();
  assert.match(checkedPage.roots.main.textContent, /已签到：今天已签到/);
});

 test("立即签到只提交保存的 revision 和账号身份，显示全部安全结果且阻止草稿、保存中及重复执行", async () => {
  const result = Promise.withResolvers<Response>();
  const saveGate = Promise.withResolvers<void>();
  const calls: { url: string; body: unknown }[] = [];
  const page = await loadPage(wrap({ ...base, key: { id: "account", key: "secret-api", cred: "secret-cred" }, checkin: { type: "code", source: "return {};" } }), {
    beforeSave: () => saveGate.promise,
    fetch(url: string, init: RequestInit) {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("x-page-token"), "page-token-fixture");
      return result.promise;
    },
  });
  const button = () => page.byLabel("账号 1 立即签到");
  assert.equal(button().disabled, false);
  const run = button().fire("click");
  assert.equal(button().disabled, true);
  await button().fire("click");
  assert.deepEqual(calls, [{ url: "api/checkin/run", body: { revision: "fixture-revision-0", providerId: "main", keyId: "account" } }]);
  result.resolve(Response.json({ outcome: "claimed", message: "real result <b>", credit: 0, streak: 3, until: "2027-01-01", ignored: "must-not-display" }));
  await run;
  assert.match(page.roots.main.textContent, /结果：claimed；real result <b>；额度：0；连续签到：3；有效期：2027-01-01/);
  assert.doesNotMatch(page.roots.main.textContent, /must-not-display/);
  const name = page.field("显示名称").children.find(el => el.tag === "input");
  name.fire("input", "new draft");
  assert.equal(button().disabled, true);
  await button().fire("click");
  assert.equal(calls.length, 1);
  const save = page.roots.save.fire("click");
  assert.equal(button().disabled, true);
  saveGate.resolve();
  await save;
  assert.equal(button().disabled, false);
  await button().fire("click");
  assert.deepEqual(calls.at(-1)!.body, { revision: "fixture-revision-1", providerId: "main", keyId: "account" });
});

 test("继承账号只读且可签到；字符串继承 provider cred，对象和池只使用外层 cred", async () => {
  const key = ["string-key", { key: "object-key" }, { key: "blank-key", cred: " " },
    { id: "eligible", key: "account-key", cred: "own" }, { keys: [{ key: "member-key", cred: "member-only" }] },
    { id: "pool", keys: ["pool-key", { key: "pool-key-2", cred: "member" }], cred: "outer" }];
  const calls: unknown[] = [];
  const page = await loadPage(wrap({ baseURL: base.baseURL, templates: ["accounts"] }, {
    defaultTemplate: { cred: "provider-cred", checkin: { type: "code", source: "return {};" } }, templates: { accounts: { key } },
  }), { fetch(_url: string, init: RequestInit) { calls.push(JSON.parse(String(init.body))); return Response.json({ outcome: "done" }); } });
  assert.match(page.roots.main.textContent, /只读继承账号/);
  assert.equal(page.byLabel("账号 1 API key"), undefined);
  assert.equal(page.all().filter(el => /立即签到$/.test(el.attrs["aria-label"] ?? "")).length, 6, "one action per account or outer pool");
  for (const index of [1, 4, 6]) {
    assert.equal(page.byLabel(`账号 ${index} 立即签到`).disabled, false);
    await page.byLabel(`账号 ${index} 立即签到`).fire("click");
  }
  for (const index of [2, 3, 5]) assert.equal(page.byLabel(`账号 ${index} 立即签到`).disabled, true);
  assert.deepEqual(calls, ["key-1", "eligible", "pool"].map(keyId => ({ revision: "fixture-revision-0", providerId: "main", keyId })));
  page.byLabel("签到方式").fire("change", "disabled");
  assert.equal(page.byLabel("账号 1 立即签到").disabled, true);
  await page.roots.revert.fire("click");
  assert.equal(page.byLabel("账号 1 立即签到").disabled, false);
});

 test("令牌预设的池外层 cred 可编辑并启用唯一签到动作", async () => {
  const page = await loadPage(wrap({ ...base, key: { keys: ["pool-key"] }, checkin: { type: "preset", preset: "xingchi" } }));
  assert.equal(page.byLabel("账号 1 立即签到").disabled, true);
  page.byLabel("账号 1 cred").fire("input", "outer-credential");
  assert.equal(page.byLabel("账号 1 立即签到").disabled, true);
  await page.roots.save.fire("click");
  assert.equal(page.byLabel("账号 1 立即签到").disabled, false);
  assert.equal(page.saved().providers.main.key.cred, "outer-credential");
  assert.equal(page.all().filter(el => /立即签到$/.test(el.attrs["aria-label"] ?? "")).length, 1);
});

 test("签到动作拒绝禁用供应商、空凭据和无效策略；服务错误真实显示", async () => {
  for (const override of [{ enabled: false }, { checkin: false }, { checkin: { type: "code", source: " " } }, { key: { key: "k", cred: " " } }]) {
    const page = await loadPage(wrap({ ...base, key: { key: "k", cred: "cred" }, checkin: { type: "code", source: "return {};" }, ...override }));
    assert.equal(page.byLabel("账号 1 立即签到").disabled, true);
  }
  const page = await loadPage(wrap({ ...base, key: { key: "k", cred: "cred" }, checkin: { type: "code", source: "return {};" } }), {
    fetch() { return Response.json({ error: "配置已被修改，请刷新页面" }, { status: 409 }); },
  });
  await page.byLabel("账号 1 立即签到").fire("click");
  assert.match(page.roots.main.textContent, /签到失败：配置已被修改，请刷新页面/);
  assert.equal(page.byLabel("账号 1 立即签到").disabled, false);
});

 test("JSON 导入端口不会写入私有配置，运行参数保存即时应用并更新 revision", async () => {
  const page = await loadPage({ providers: {} });
  page.nav("导入/导出").fire("click");
  await page.importFile(JSON.stringify({ providers: {}, pagePort: " 45001 " }));
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), { version: 3, providers: {} });
  assert.match(page.roots.status.textContent, /服务已保存并即时应用/);
  assert.match(page.roots.status.textContent, /pagePort 仅用于启动服务和连接插件，未写入私有配置/);
  await page.importFile(JSON.stringify({ providers: {}, global: { maxMessages: 10 } }));
  await page.roots.save.fire("click");
  assert.deepEqual(page.requests.filter(request => request.action === "set").map(request => request.body.revision), ["fixture-revision-0", "fixture-revision-1"]);
  assert.equal(page.saved().defaultTemplate.maxMessages, 10);
});


test("导入文件只替换当前草稿，拒绝无效内容和超限文件", async () => {
  const page = await loadPage(wrap({ ...base, name: "before" }));
  const staged = wrap({ ...base, name: "imported" });
  await page.importFile(JSON.stringify(staged));
  assert.equal(page.requests.filter(({ action }) => action === "set").length, 0);
  assert.equal(page.roots.save.disabled, false);
  for (const [text, size, message] of [
    ["{invalid", undefined, /导入失败/],
    ["[]", undefined, /最外层必须是 JSON 对象/],
    ["42", undefined, /最外层必须是 JSON 对象/],
    ["{}", 16 * 1024 * 1024 + 1, /超过 16 MiB/],
  ] as const) {
    await page.importFile(text, size);
    assert.match(page.roots.status.textContent, message);
    assert.equal(page.byLabel("导入 JSON 配置文件").value, "");
  }
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.name, "imported");
});

test("导出使用服务响应格式化 JSON，脏草稿禁用导出并显示非密钥警告", async () => {
  const telegramHash = "telegram-api-hash-secret";
  const exported = { providers: { main: { ...base, name: "saved", key: "rotated-refresh" } },
    telegramAccounts: { apiId: 12345, apiHash: telegramHash, accounts: ["personal"] } };
  const page = await loadPage(wrap({ ...base, name: "saved" }), {
    exportOptions: exported,
    exportWarnings: ["共享签到凭据冲突：main"],
  });
  const anchors: HTMLAnchorElement[] = [];
  let downloadedBlob: { text(): Promise<string> } | undefined;
  const click = page.window.HTMLAnchorElement.prototype.click;
  const createObjectURL = URL.createObjectURL;
  const revokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => {
    if (typeof blob === "object" && blob !== null && "text" in blob && typeof blob.text === "function") downloadedBlob = blob;
    return "blob:fixture";
  };
  URL.revokeObjectURL = () => {};
  page.window.HTMLAnchorElement.prototype.click = function () { anchors.push(this); };
  try {
    page.nav("导入/导出").fire("click");
    const button = page.all().find((element) => element.tag === "button" && element.textContent === "生成 JSON");
    assert.ok(button);
    assert.equal(button.disabled, false);
    await button.fire("click");
    assert.equal(page.requests.filter(({ action }) => action === "export").length, 1);
    assert.equal(anchors.length, 0);
    assert.equal(page.byLabel("导出 JSON 输出框").value, JSON.stringify(exported, null, 2) + "\n");
    assert.match(page.roots.status.textContent, /共享签到凭据冲突：main/);
    await clickButton(page, "下载文件");
    assert.equal(anchors[0].download, "magpie-autocompact-options.json");
    const text = await downloadedBlob!.text();
    assert.equal(text, JSON.stringify(exported, null, 2) + "\n");
    assert.match(text, new RegExp(telegramHash));
    const password = "correct horse battery staple";
    const encrypted = await encryptTransfer(text, password);
    assert.doesNotMatch(encrypted, new RegExp(telegramHash));
    assert.deepEqual(JSON.parse(await decryptTransfer(encrypted, password)), exported);
    await assert.rejects(() => decryptTransfer(encrypted, "wrong password"), /解密失败/);
    await page.importFile(JSON.stringify(wrap({ ...base, name: "draft" })));
    assert.equal(page.all().find((element) => element.tag === "button" && element.textContent === "生成 JSON")?.disabled, true);
  } finally {
    page.window.HTMLAnchorElement.prototype.click = click;
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
  }
});

test("页面缺少 crypto.subtle 时加密备份与 Web Crypto 双向兼容", async (t) => {
  const text = JSON.stringify({ name: "测试配置" });
  const password = "备份密码🔑";
  const native = await encryptTransfer(text, password);
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  const mock = t.mock.getter(globalThis, "crypto", () => ({ getRandomValues }));
  const fallback = await encryptTransfer(text, password);
  assert.equal(await decryptTransfer(native, password), text);
  await assert.rejects(decryptTransfer(native, "wrong"), /解密失败/);
  mock.mock.restore();
  assert.equal(await decryptTransfer(fallback, password), text);
});

test("文本导入支持解密和重试，剪贴板被拒绝时选中完整输出", async () => {
  const page = await loadPage(wrap(base));
  page.nav("导入/导出").fire("click");
  const input = page.byLabel("导入 JSON 输入框");
  const output = page.byLabel("导出 JSON 输出框");
  const password = page.byLabel("AES-256 密码（可选）");
  Object.defineProperty(page.window.navigator, "clipboard", { value: {
    async writeText() { throw new Error("blocked"); },
  } });
  await clickButton(page, "生成 JSON");
  await clickButton(page, "复制输出");
  assert.equal((output.el as HTMLTextAreaElement).selectionEnd, output.value.length);
  assert.match(page.roots.status.textContent, /已选中/);
  await password.fire("input", "wrong");
  assert.equal(output.value, "");
  const encrypted = await encryptTransfer(JSON.stringify(wrap({ ...base, name: "from text" })), "correct");
  await input.fire("input", encrypted);
  const stage = async () => {
    await clickButton(page, "载入草稿");
    for (let i = 0; i < 100 && (input.el as HTMLTextAreaElement).readOnly; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await stage();
  assert.match(page.roots.status.textContent, /解密失败/);
  assert.equal(input.value, encrypted);
  await password.fire("input", "correct");
  await stage();
  assert.equal(page.requests.some(({ action }) => action === "set"), false);
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.name, "from text");
});

test("导出请求失败只显示错误，不提交配置", async () => {
  const page = await loadPage(wrap(base), { exportFailure: true });
  page.nav("导入/导出").fire("click");
  await page.all().find((element) => element.tag === "button" && element.textContent === "生成 JSON")?.fire("click");
  assert.match(page.roots.status.textContent, /导出失败：配置导出失败/);
  assert.equal(page.requests.filter(({ action }) => action === "set").length, 0);
});

test("首次读取失败保持保存禁用，不把配置请求交给宿主", async () => {
  const page = await loadPage({ providers: {} }, { loadResponse: new Response("unavailable", { status: 503 }) });
  assert.match(page.roots.status.textContent, /读取配置失败：无法连接配置服务，请刷新页面/);
  assert.equal(page.roots.save.disabled, true);
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  assert.deepEqual(page.requests.map(request => request.action), ["get"]);
});

test("保存冲突保留当前 JSON 草稿和原 revision", async () => {
  const page = await loadPage(wrap(base));
  page.nav("导入/导出").fire("click");
  const draft = { ...wrap(base), defaultTemplate: { maxMessages: 20 } };
  await page.importFile(JSON.stringify(draft));
  page.makeNextSaveStale();
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  assert.match(page.roots.status.textContent, /配置已被修改，请复制草稿后刷新页面/);
  assert.match(page.roots.status.textContent, /配置已被修改/);
  assert.equal(page.roots.save.disabled, false);
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), { version: 3, ...draft });
  assert.deepEqual(page.requests.filter(request => request.action === "set").map(request => request.body.revision), ["fixture-revision-0", "fixture-revision-0"]);
});

test("保存期间编辑保留新草稿，阻止重复提交并以已提交快照还原", async () => {
  const gate = Promise.withResolvers<void>();
  const page = await loadPage(wrap(base), { beforeSave: () => gate.promise });
  const name = () => page.field("显示名称").children.find(element => element.tag === "input");
  name().fire("input", "saved name");
  const pending = page.roots.save.fire("click");
  await page.roots.save.fire("click");
  name().fire("input", "new draft");
  gate.resolve();
  await pending;
  assert.equal(page.requests.filter(request => request.action === "set").length, 1);
  assert.equal(page.saved().providers.main.name, "saved name");
  assert.equal(name().value, "new draft");
  assert.match(page.roots.status.textContent, /当前新草稿尚未保存/);
  assert.equal(page.roots.save.disabled, false);
  await page.roots.revert.fire("click");
  assert.equal(name().value, "saved name");
});

test("重启服务按钮等待新页面令牌、刷新 revision 并保留未保存草稿", async () => {
  let restarted = false, restarts = 0;
  const runtime: PageObject = {
    token: undefined,
    fetch: async (url: string, init: RequestInit = {}) => {
      if (url === "api/service/restart") {
        restarts++;
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "omit");
        assert.equal(new Headers(init.headers).get("x-page-token"), "page-token-fixture");
        assert.deepEqual(JSON.parse(String(init.body)), {});
        restarted = true;
        return Response.json({ accepted: true }, { status: 202 });
      }
      if (url === "index.html") {
        if (restarted) runtime.token = "restarted-token";
        return new Response(`<meta name="page-token" content="${restarted ? "restarted-token" : "page-token-fixture"}">`, { status: 200 });
      }
      throw new Error(`unexpected request: ${url}`);
    },
  };
  const page = await loadPage(wrap(base), runtime);
  const name = () => page.field("显示名称").children.find(element => element.tag === "input");
  name().fire("input", "draft");
  const before = page.requests.length;
  await page.roots.restart.fire("click");
  assert.equal(restarts, 1);
  assert.deepEqual(page.requests.slice(before).map(request => request.action), ["get"]);
  assert.equal(runtime.token, "restarted-token");
  assert.match(page.roots.status.textContent, /服务已重启/);
  assert.equal(name().value, "draft");
  assert.equal(page.roots.save.disabled, false);
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.name, "draft");
});

test("Telegram 非法 JSON 结构可见且不重写，经明确重置后才可保存", async () => {
  const page = await loadPage({ providers: {} });
  const invalid = { providers: {}, global: { maxMessages: 5, telegramAccounts: { ...telegramAccounts, password: "sensitive" } } };
  page.nav("导入/导出").fire("click");
  await page.importFile(JSON.stringify(invalid));
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  page.nav("Telegram 账号").fire("click");
  assert.match(page.field("应用凭据与账号").textContent, /配置结构无效/);
  assert.doesNotMatch(page.roots.main.textContent, /sensitive/);
  page.nav("Telegram 账号").fire("click");
  page.field("应用凭据与账号").children[0].children.find((el) => el.tag === "button").fire("click");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), { version: 3, providers: {}, defaultTemplate: { maxMessages: 5 } });
});

test("扫码图片过期即隐藏，轮询保留密码输入，提交立即清空，临时信息不进入配置", async () => {
  const options = { providers: {}, telegramAccounts: { ...telegramAccounts, accounts: ["personal"] } };
  const timers = new Map<number, () => unknown>();
  let seq = 0, now = 1000;
  const runNext = async () => {
    const [key, task] = [...timers][0];
    timers.delete(key);
    await task();
  };
  let reply: PageObject = { state: "qr", image: "data:image/png;base64,AA==", expires: 2 };
  const submissions: PageObject[] = [];
  const page = await loadPage(options, {
    Date: { now: () => now },
    setTimeout(task: () => unknown) { timers.set(++seq, task); return seq; },
    clearTimeout(key: number) { timers.delete(key); },
    fetch(url: string, init: RequestInit) {
      if (url === "api/telegram/status") return Response.json({ state: "empty" });
      if (url === "api/telegram/start") return Response.json({ state: "starting", flowId: "fixture-flow" });
      if (url === "api/telegram/password") {
        submissions.push(JSON.parse(String(init.body)));
        return Response.json({ state: "verifying" });
      }
      if (url === "api/telegram/poll") return Response.json(reply);
      throw new Error("unexpected request");
    },
  });
  page.nav("Telegram 账号").fire("click");
  await nextTurn();
  assert.match(page.roots.main.textContent, /当前连接未加密/);
  await clickButton(page, "扫码登录");
  await runNext();
  assert.equal(page.all().find((el) => el.tag === "img").attrs.src, reply.image);
  now = 2000;
  await runNext();
  assert.equal(page.all().some((el) => el.tag === "img"), false);
  reply = { state: "password" };
  await runNext();
  const password = page.byLabel("两步验证密码");
  password.fire("input", " fixture-password ");
  await runNext();
  assert.equal(page.byLabel("两步验证密码"), password);
  clickButton(page, "提交密码");
  assert.equal(password.value, "");
  assert.equal(page.byLabel("两步验证密码"), undefined);
  assert.deepEqual(submissions, [{ flowId: "fixture-flow", password: " fixture-password " }]);
  await nextTurn();
  reply = { state: "saved" };
  await runNext();
  assert.equal(timers.size, 0);
  assert.match(page.roots.main.textContent, /本机已保存/);
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved(), options);
});

test("宿主隐藏配置页或编辑表单时取消迟到的扫码任务，不重放失效请求", async () => {
  const events: Record<string, () => void> = {};
  const cancelled: PageObject[] = [];
  let start = Promise.withResolvers<Response>();
  const page = await loadPage({ providers: {}, telegramAccounts: { ...telegramAccounts, accounts: ["personal"] } }, {
    addEventListener(name: string, callback: () => void) { events[name] = callback; },
    fetch(url: string, init: RequestInit) {
      if (url === "api/telegram/status") return Response.json({ state: "saved" });
      if (url === "api/telegram/start") return start.promise;
      if (url === "api/telegram/cancel") {
        cancelled.push(JSON.parse(String(init.body)));
        return Response.json({ state: "cancelled" });
      }
      throw new Error("unexpected request");
    },
  });
  page.nav("Telegram 账号").fire("click");
  await nextTurn();
  const pending = clickButton(page, "重新扫码");
  events["magpie-hide"]();
  start.resolve(Response.json({ state: "starting", flowId: "late-flow" }));
  await pending;
  assert.deepEqual(cancelled, [{ flowId: "late-flow" }]);
  start = Promise.withResolvers<Response>();
  const next = clickButton(page, "重新扫码");
  start.resolve(Response.json({ state: "starting", flowId: "active-flow" }));
  await next;
  page.visibility(true);
  page.byLabel("Telegram 账号 1 ID").fire("input", "other");
  assert.deepEqual(cancelled, [{ flowId: "late-flow" }, { flowId: "active-flow" }]);
  assert.match(page.roots.main.textContent, /请先保存配置/);
  await page.roots.revert.fire("click");
  await nextTurn();
  start = Promise.withResolvers<Response>();
  const stale = clickButton(page, "重新扫码");
  start.resolve(Response.json({ error: "forbidden" }, { status: 403 }));
  await stale;
  assert.match(page.roots.main.textContent, /配置页已失效，请刷新页面/);
  assert.doesNotMatch(page.roots.main.textContent, /forbidden/);
});

test("Keyruo 账号与密钥池独立选择 Telegram，保留网页令牌和池成员配置", async () => {
  const keys = [{ key: "one", cred: "seed-one" }, { keys: [{ key: "two", cred: "member" }], cred: "seed-two" }];
  const page = await loadPage(wrap({ ...base, key: keys, checkin: { type: "preset", preset: "keyruo" } }, { telegramAccounts }));
  page.byLabel("账号 1 Telegram 账号").fire("change", "work");
  page.byLabel("账号 2 Telegram 账号").fire("change", "personal");
  page.byLabel("账号 2 cred").fire("input", "new-seed");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [
    { ...keys[0], telegramAccount: "work" }, { ...keys[1], telegramAccount: "personal", cred: "new-seed" },
  ]);
});

test("自定义签到按继承的方式选择 Telegram 账号，保留手填、清除和预设行为", async () => {
  for (const type of ["code", "module", "upload"]) {
    const options = wrap({ ...base, templates: ["t"], key: { key: "k", cred: " manual ", extra: true } },
      { telegramAccounts, templates: { t: { checkin: { type, source: type === "module" ? "./checkin.mjs" : "return {};" } } } });
    const page = await loadPage(options);
    const label = "账号 1 cred 选择 Telegram 账号";
    assert.deepEqual(page.byLabel(label).children.map((option) => option.value), ["", "personal", "work"]);
    assert.equal(page.byLabel("账号 1 cred").value, " manual ");
    page.byLabel(label).fire("change", "work");
    await page.roots.save.fire("click");
    assert.deepEqual(page.saved().providers.main.key, { key: "k", cred: "work", extra: true });
    page.byLabel("账号 1 cred").fire("input", " custom ");
    assert.equal(page.byLabel(label).value, "");
    await page.roots.save.fire("click");
    assert.equal(page.saved().providers.main.key.cred, " custom ");
    clickButton(page, "清除 账号 1 cred（使用默认凭据）");
    await page.roots.save.fire("click");
    assert.deepEqual(page.saved().providers.main.key, { key: "k", extra: true });
    page.byLabel("签到方式").fire("change", "preset");
    assert.equal(page.byLabel(label), undefined);
  }
});

test("API key 简写、兼容别名和账号池通过表单编辑，未修改保留原格式", async () => {
  for (const source of ["one", { key: "one", cred: "token", extra: "keep" }, ["one", { id: "pool", keys: ["two", { key: "three", cred: "third" }] }]]) {
    const page = await loadPage(wrap({ baseURL: base.baseURL, apiKey: source }));
    await page.roots.save.fire("click");
    assert.deepEqual(page.saved().providers.main.apiKey, source);
    page.byLabel("账号 1 API key").fire("input", "edited");
    await page.roots.save.fire("click");
    const result = page.saved().providers.main;
    assert.equal(Object.hasOwn(result, "apiKey"), false);
    const first = Array.isArray(result.key) ? result.key[0] : result.key;
    assert.equal(typeof first === "string" ? first : first.key, "edited");
    if (typeof source === "object" && !Array.isArray(source)) assert.equal(first.extra, "keep");
    if (Array.isArray(source)) assert.deepEqual(result.key[1], source[1]);
  }
});

test("自定义签到按池选择 Telegram 账号，保留逐密钥表单且不串改其他账号", async () => {
  const page = await loadPage(wrap({ ...base, checkin: { type: "code", source: "return {};" }, key: [{ key: "first", cred: "first-cred" }, { id: "pool", keys: ["second", { key: "third", cred: "third-cred", extra: true }] }] }, { telegramAccounts }));
  assert.equal(page.byLabel("账号 2 池密钥 1 cred 选择 Telegram 账号"), undefined);
  page.byLabel("账号 2 cred 选择 Telegram 账号").fire("change", "personal");
  assert.equal(page.byLabel("账号 2 cred").value, "personal");
  assert.equal(page.byLabel("账号 2 balance_key"), undefined, "账号池不显示余额凭据表单");
  page.byLabel("账号 2 池密钥 1").fire("input", "new-second");
  page.byLabel("账号 2 池密钥 1 cred").fire("input", "second-cred");
  page.byLabel("账号 2 池密钥 2 balance_key").fire("input", "third-balance");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [{ key: "first", cred: "first-cred" }, {
    id: "pool", cred: "personal", keys: [
      { key: "new-second", cred: "second-cred" }, { key: "third", cred: "third-cred", extra: true, balance_key: "third-balance" },
    ],
  }]);
  page.byLabel("账号 2 池密钥 1 cred").fire("input", "");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.key[1].keys[0].cred, "", "空凭据显式覆盖默认值");
  clickButton(page, "清除 账号 2 池密钥 1 cred（使用默认凭据）");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main.key[1].keys[0], "cred"), false);
});

test("表单添加删除账号和池密钥，空密钥阻止保存", async () => {
  const page = await loadPage(wrap({ ...base }));
  clickButton(page, "添加账号池");
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  assert.match(page.roots.status.textContent, /无法保存/);
  page.byLabel("账号 2 池密钥 1").fire("input", "pool-one");
  clickButton(page, "添加 账号 2 池密钥");
  page.byLabel("账号 2 池密钥 2").fire("input", "pool-two");
  clickButton(page, "移除 账号 2 池密钥 1");
  clickButton(page, "添加 API key 账号");
  page.byLabel("账号 3 API key").fire("input", "last");
  page.byLabel("移除 账号 1").fire("click");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [{ keys: ["pool-two"] }, "last"]);
});

test("账号与密钥仅在供应商显示，继承复制与重置隔离全局账号", async () => {
  const globalKey = { key: "global", cred: "global-cred", balance_key: JSON.stringify({ key: "global-balance", user_id: 42, extra: "keep" }) };
  const page = await loadPage(wrap({ baseURL: base.baseURL, templates: ["t"] }, { defaultTemplate: { key: globalKey }, templates: { t: {} } }));
  for (const name of ["默认模板", "t"]) {
    page.nav(name).fire("click");
    assert.equal(page.field("账号与密钥"), undefined);
    assert.equal(page.field("API key / 账号池"), undefined);
  }
  page.nav("main").fire("click");
  assert.equal(page.field("余额查询密钥"), undefined);
  assert.equal(page.byLabel("账号 1 API key"), undefined);
  clickButton(page, "复制继承的账号配置");
  page.byLabel("账号 1 API key").fire("input", "main-key");
  page.byLabel("账号 1 balance_key").fire("input", "main-balance");
  await page.roots.save.fire("click");
  const layer = page.saved().providers.main;
  assert.deepEqual(layer.key, { key: "main-key", cred: "global-cred", balance_key: JSON.stringify({ key: "main-balance", user_id: 42, extra: "keep" }) });
  assert.equal(Object.hasOwn(layer, "balance_key"), false);
  page.field("API key / 账号池").children[0].children.find((el) => el.tag === "button").fire("click");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main, "key"), false);
  assert.deepEqual(page.saved().defaultTemplate.key, globalKey);
});

test("余额字符串未编辑逐字保存，编辑 JSON 令牌与 ID 保留元数据", async () => {
  for (const balance_key of [" legacy ", ' { "key": "token", "user_id": 42, "metadata": { "note": "keep" } } ' ]) {
    const page = await loadPage(wrap({ ...base, key: { key: "api", cred: "checkin", balance_key } }));
    assert.equal(page.byLabel("账号 1 balance_key").attrs.type, "password");
    await page.roots.save.fire("click");
    assert.equal(page.saved().providers.main.key.balance_key, balance_key);
    page.byLabel("账号 1 balance_key").fire("input", "edited");
    await page.roots.save.fire("click");
    const saved = page.saved().providers.main.key;
    assert.equal(saved.cred, "checkin");
    assert.equal(saved.balance_key, balance_key.trimStart().startsWith("{") ? JSON.stringify({ key: "edited", user_id: 42, metadata: { note: "keep" } }) : "edited");
  }
});

test("账号池不显示账号级余额表单，只编辑池内密钥", async () => {
  const first = { key: "api-one", cred: "first-cred", balance_key: JSON.stringify({ key: "one", user_id: 1, metadata: { keep: true } }) };
  const binding = { key: "api-three", extra: "binding", balance_key: JSON.stringify({ key: "three", user_id: "3", note: "keep" }) };
  const pool = { id: "pool", balance_key: "pool", keys: ["api-two", binding] };
  const page = await loadPage(wrap({ ...base, balance: "newapi", key: [first, pool] }));
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [first, pool]);
  assert.equal(page.byLabel("账号 2 balance_key"), undefined, "账号池不显示账号级余额表单");
  page.byLabel("账号 1 balance_key 用户 ID").fire("input", "");
  page.byLabel("账号 2 池密钥 1 balance_key").fire("input", "two");
  assert.equal(page.byLabel("账号 2 池密钥 1 balance_key").value, "two");
  page.byLabel("账号 2 池密钥 1 balance_key 用户 ID").fire("input", "002");
  page.byLabel("账号 2 池密钥 2 balance_key 用户 ID").fire("input", "4");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.key, [
    { ...first, balance_key: JSON.stringify({ key: "one", metadata: { keep: true } }) },
    { ...pool, keys: [
      { key: "api-two", balance_key: JSON.stringify({ key: "two", user_id: "002" }) },
      { ...binding, balance_key: JSON.stringify({ key: "three", user_id: "4", note: "keep" }) },
    ] },
  ]);
  page.byLabel("账号 2 池密钥 1 balance_key 用户 ID").fire("input", "");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.key[1].balance_key, "pool", "隐藏的账号池余额凭据应原样保留");
  assert.equal(page.saved().providers.main.key[1].keys[0].balance_key, JSON.stringify({ key: "two" }));
  assert.equal(page.byLabel("账号 1 balance_key 2"), undefined);
});

test("apiKey 账号余额 ID 编辑保存为嵌套 JSON 字符串，其他账号和 cred 保持隔离", async () => {
  const original = [{ key: "model-a", cred: "checkin-a", balance_key: JSON.stringify({ key: "system-a", user_id: 42, extra: { keep: true } }) },
    { key: "model-b", cred: "checkin-b", balance_key: "system-b" }];
  const page = await loadPage(wrap({ baseURL: base.baseURL, balance: "newapi", apiKey: original }));
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.apiKey, original);
  page.byLabel("账号 1 balance_key 用户 ID").fire("input", "399733");
  await page.roots.save.fire("click");
  const saved = page.saved().providers.main;
  assert.equal(Object.hasOwn(saved, "apiKey"), false);
  assert.equal(Object.hasOwn(saved, "balance_key"), false);
  assert.deepEqual(saved.key, [{ ...original[0], balance_key: JSON.stringify({ key: "system-a", user_id: "399733", extra: { keep: true } }) }, original[1]]);
  const reopened = await loadPage(page.saved());
  assert.equal(reopened.byLabel("账号 1 balance_key 用户 ID").value, "399733");
  await reopened.roots.save.fire("click");
  assert.deepEqual(reopened.saved().providers.main, saved);
});

test("无效余额 JSON 和用户 ID 可编辑且阻止保存，修正后保存字符串", async () => {
  for (const balance_key of ["{broken", JSON.stringify({ key: "token", user_id: "1e2" }), { key: "legacy-object" }, ["legacy-array"]]) {
    const page = await loadPage(wrap({ ...base, key: { key: "api", balance_key } }));
    await page.roots.save.fire("click");
    assert.equal(page.saved(), undefined);
    assert.match(page.roots.status.textContent, /无法保存/);
    if (typeof balance_key === "string" && balance_key !== "{broken") {
      assert.equal(page.byLabel("账号 1 balance_key 用户 ID").value, "1e2");
      page.byLabel("账号 1 balance_key 用户 ID").fire("input", "007");
    } else {
      assert.equal(page.byLabel("账号 1 balance_key").value, typeof balance_key === "string" ? balance_key : JSON.stringify(balance_key));
      page.byLabel("账号 1 balance_key").fire("input", JSON.stringify({ key: "token", user_id: "007" }));
    }
    await page.roots.save.fire("click");
    assert.equal(page.saved().providers.main.key.balance_key, JSON.stringify({ key: "token", user_id: "007" }));
  }
});

test("旧配置级余额字段无表单入口，导入后提示账号迁移且不能保存", async () => {
  for (const options of [
    wrap({ ...base, balance_key: "old" }),
    wrap({ ...base }, { defaultTemplate: { balance_key: "old" } }),
    wrap({ ...base, templates: ["t"] }, { templates: { t: { balance_key: "old" } } }),
  ]) {
    const page = await loadPage(options);
    for (const name of ["默认模板", ...(options.templates ? ["t"] : []), "main"]) {
      page.nav(name).fire("click");
      assert.equal(page.field("余额查询密钥"), undefined);
      assert.equal(page.all().some((el) => el.tag === "button" && /复制继承的余额|添加余额查询密钥/.test(el.textContent)), false);
    }
    await page.roots.save.fire("click");
    assert.equal(page.saved(), undefined);
    assert.match(page.roots.status.textContent, /balance_key.*迁移.*账号对象/);
    page.nav("导入/导出").fire("click");
    await page.importFile(JSON.stringify(wrap({ ...base, key: { key: "api", balance_key: "migrated" } })));
    await page.roots.save.fire("click");
    assert.deepEqual(page.saved().providers.main.key, { key: "api", balance_key: "migrated" });
  }
});

test("模型 options 和 variants 表单编辑嵌套类型、自定义名称及数组并保存", async () => {
  const page = await loadPage(wrap({ ...base, models: { m: {
    options: { "a.b": { items: [1, false, null, "old"] }, keep: { custom: true } }, variants: { custom: { effort: "old" } }, family: "old-family",
  } } }));
  page.byLabel("m options.a.b.items.0").fire("input", "2.5");
  page.byLabel("m options.a.b.items.1").fire("change", "true");
  page.byLabel("m options.a.b.items.3").fire("input", "new");
  page.byLabel("m variants.custom.effort").fire("input", "high");
  page.byLabel("m 其他元数据.family").fire("input", "new-family");
  page.byLabel("添加 m options 字段").fire("click");
  page.byLabel("m options.option 名称").fire("change", "nested");
  page.byLabel("m options.nested 类型").fire("change", "object");
  page.byLabel("添加 m options.nested 字段").fire("click");
  page.byLabel("m options.nested.option 类型").fire("change", "array");
  page.byLabel("添加 m options.nested.option 列表项").fire("click");
  page.byLabel("m options.nested.option.0 类型").fire("change", "null");
  page.byLabel("m variants 添加推理档位").fire("change", "high");
  page.byLabel("添加 m variants.high 字段").fire("click");
  page.byLabel("m variants.high.option 名称").fire("change", "budget");
  page.byLabel("m variants.high.budget 类型").fire("change", "number");
  page.byLabel("m variants.high.budget").fire("input", "1024");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.models.m, {
    options: { "a.b": { items: [2.5, true, null, "new"] }, keep: { custom: true }, nested: { option: [null] } },
    variants: { custom: { effort: "high" }, high: { budget: 1024 } }, family: "new-family",
  });
  page.byLabel("移除 m options.a.b.items.0").fire("click");
  page.byLabel("移除 m variants.custom").fire("click");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.models.m.options["a.b"].items, [true, null, "new"]);
  assert.deepEqual(page.saved().providers.main.models.m.variants, { high: { budget: 1024 } });
});

test("表单密钥显示切换不修改配置，嵌套字段重名保留原值", async () => {
  const page = await loadPage(wrap({ ...base, models: { m: { options: { first: 1, second: 2 } } } }));
  const input = page.byLabel("账号 1 API key");
  assert.equal(input.attrs.type, "password");
  page.byLabel("显示/隐藏账号 1 API key").fire("click");
  assert.equal(input.type, "text");
  page.byLabel("显示/隐藏账号 1 API key").fire("click");
  assert.equal(input.type, "password");
  page.byLabel("m options.first 名称").fire("change", "second");
  assert.match(page.roots.status.textContent, /名称不能为空或重复/);
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.key, "k");
  assert.deepEqual(page.saved().providers.main.models.m.options, { first: 1, second: 2 });
});

test("摘要引用另一供应商时页面与服务端一致", async () => {
  const providers = {
    main: { ...base, summary: { provider: "sum" } },
    sum: { ...base, models: { small: { id: "s" } } },
  };
  for (const options of [
    { providers },
    { providers: { ...providers, sum: { ...providers.sum, enabled: false } } },
    { providers: { ...providers, sum: { ...base } } },
    { providers: { ...providers, sum: { ...base }, main: { ...base, summary: { provider: "sum", model: "s" } } } },
  ]) assert.equal(L.validateAll(options).length === 0, await serverAccepts(options), JSON.stringify(options));
});

test("全局与模板提供 baseURL/key 时不再报缺失", () => {
  const options = { defaultTemplate: { baseURL: base.baseURL, key: "k" }, templates: { t: { maxMessages: 10 } }, providers: { main: { templates: ["t"] } } };
  assert.deepEqual(L.validateAll(options), []);
});

test("错误按作用域归属", () => {
  const options = { defaultTemplate: { maxMessages: -1 }, templates: { t: { timeoutMs: 1 } }, providers: { Bad: { ...base } } };
  const scopes = new Set(L.validateAll(options).map((e) => e.scope));
  assert.ok(scopes.has("defaultTemplate") && scopes.has("template:t") && scopes.has("provider:Bad"));
});

test("mergeConfig 与服务端合并语义一致：对象递归、数组整项替换", () => {
  const merged = L.mergeConfig({ a: { x: 1, y: [1] }, b: 1 }, { a: { y: [2, 3], z: 2 }, b: { c: 1 } });
  assert.deepEqual(merged, { a: { x: 1, y: [2, 3], z: 2 }, b: { c: 1 } });
});

test("嵌套 balance_key 字符串覆盖不会合并其他令牌的用户 ID", () => {
  const options = wrap({ baseURL: base.baseURL, templates: ["t"], key: { key: "api", balance_key: JSON.stringify({ key: "own" }) } }, {
    defaultTemplate: { key: { key: "global-api", balance_key: JSON.stringify({ key: "global", user_id: 42 }) } },
    templates: { t: { key: { balance_key: JSON.stringify({ key: "template", user_id: "7" }) } } },
  });
  assert.equal(L.mergedFor(options, options.providers.main).key.balance_key, JSON.stringify({ key: "own" }));
  assert.equal(providerAccounts(configurations(options)[0], "main")[0].config.accountBalanceKey, JSON.stringify({ key: "own" }));
  assert.equal(L.mergedFor(options, { templates: ["t"] }).key.balance_key, JSON.stringify({ key: "template", user_id: "7" }));
});

test("setPath 删除字段并清理空父对象，getPath 读取嵌套值", () => {
  const cfg = { summary: { timeoutMs: 1 }, name: "n" };
  L.setPath(cfg, ["summary", "timeoutMs"], undefined);
  assert.deepEqual(cfg, { name: "n" });
  L.setPath(cfg, ["responses", "timeoutMs"], 5);
  assert.equal(L.getPath(cfg, ["responses", "timeoutMs"]), 5);
  L.setPath(cfg, ["nope", "deep"], undefined);
  assert.deepEqual(Object.keys(cfg), ["name", "responses"]);
});

test("renameKey 保持顺序", () => {
  const o = { a: 1, b: 2, c: 3 };
  L.renameKey(o, "b", "x");
  assert.deepEqual(Object.keys(o), ["a", "x", "c"]);
});

test("插件与配置页使用高级供应商名称，顶栏随页面滚动", async () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const html = readFileSync(new URL("../../page/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../../page/style.css", import.meta.url), "utf8");
  assert.equal(pkg.name, "magpie-advanced-provider");
  assert.equal(pkg.magpie.name, "高级供应商");
  assert.equal(pkg.magpie.page.title, "高级供应商");
  assert.equal(pkg.magpie.page.titles.zh, "高级供应商");
  assert.equal(pkg.magpie.page.titles.en, "Advanced Provider");
  assert.match(html, /<title>高级供应商<\/title>/);
  assert.match(html, /<div id="app"><\/div>/);
  assert.match(html, /<script src="editor\/app\.js" defer><\/script>/);
  // 桌面视口（min-width: 901px）下顶栏悬浮置顶是预期行为；此断言只保证窄屏/基础规则里顶栏不会意外变成 sticky/fixed。
  // 用配对括号而非正则裁掉整个 @media 块（块内含 color-mix 的 @supports 回退，嵌套层级不固定，正则数不出来）。
  const stripBalancedBlock = (source: string, startIndex: number) => {
    const braceStart = source.indexOf("{", startIndex);
    let depth = 0;
    for (let i = braceStart; i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) return source.slice(0, startIndex) + source.slice(i + 1);
      }
    }
    return source;
  };
  let cssWithoutDesktopBreakpoint = css;
  for (let idx = cssWithoutDesktopBreakpoint.search(/@media\s*\(min-width:\s*901px\)/); idx !== -1; idx = cssWithoutDesktopBreakpoint.search(/@media\s*\(min-width:\s*901px\)/)) {
    cssWithoutDesktopBreakpoint = stripBalancedBlock(cssWithoutDesktopBreakpoint, idx);
  }
  for (const rule of cssWithoutDesktopBreakpoint.matchAll(/\.topbar\s*\{([^}]+)\}/g)) {
    assert.doesNotMatch(rule[1], /position\s*:\s*(sticky|fixed)|\btop\s*:|z-index\s*:/);
  }
  assert.match(css, /@media\s*\(min-width:\s*901px\)\s*\{[\s\S]*?\.topbar\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*40;/);
  assert.match(css, /\.sidebar\s*\{[^}]*top:\s*0;[^}]*max-height:\s*100vh;/);
  const page = await loadPage(wrap(base));
  assert.equal(page.document.querySelector(".topbar h1")?.textContent, "高级供应商");
  for (const id of ["status", "save", "revert", "migrate", "restart"]) assert.ok(page.document.getElementById(id), `missing #${id}`);
});

test("插件图标引用随包发布的 logo.svg", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
  assert.ok(pkg.files.includes("logo.svg"));
  const svg = readFileSync(new URL("../../logo.svg", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  assert.equal(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8"), svg);
  assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
});

// ---------- 手动模型元数据与 pi catalog ----------
import { CATALOG_URL, LEVELS, enrichModels } from "../lib/model-metadata.ts";
import { providerSettings } from "../lib/provider-config.ts";

const catalog = {
  openai: {
    "gpt-5": { id: "gpt-5", name: "GPT-5", provider: "openai", baseUrl: "https://api.openai.com/v1", reasoning: true, input: ["text", "image"], type: "chat",
      cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }, contextWindow: 400000, maxTokens: 128000,
      thinkingLevelMap: { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: null, max: null } },
    "gpt-x": { id: "gpt-x", name: "GPT X", provider: "openai", baseUrl: "https://api.openai.com/v1", reasoning: false, input: ["text"], type: "chat", contextWindow: 1000, maxTokens: 100 },
    "embed": { id: "embed", name: "Embed", provider: "openai", type: "embedding", input: ["text"] },
  },
  anthropic: {
    "claude-x": { id: "claude-x", name: "Claude X", provider: "anthropic", baseUrl: "https://api.anthropic.com/v1", reasoning: true, input: ["text", "image", "pdf"], type: "chat",
      compat: { supportsTemperature: false }, cost: { input: 3, output: 15 }, contextWindow: 200000, maxTokens: 64000,
      thinkingLevelMap: { low: "low", high: "high", xhigh: "xhigh" } },
  },
  proxy: { "gpt-5": { id: "gpt-5", name: "Proxy GPT-5", provider: "proxy", baseUrl: "https://proxy.test/v1", reasoning: false, input: ["text"], type: "chat" } },
};

test("catalogMetadata 与服务端 enrichModels 产出一致", () => {
  for (const id of ["gpt-5", "gpt-x", "claude-x"]) {
    const config = { id: "main", baseURL: "https://example.test/v1" };
    const expected = enrichModels({ [id]: { name: id, tool_call: true } }, config, catalog)[id];
    const source = L.findCatalogModel(catalog, id, config);
    const { name, ...rest } = L.catalogMetadata(source, id);
    const { tool_call, ...serverRest } = expected;
    assert.deepEqual({ name, ...rest }, serverRest, id);
  }
});

test("findCatalogModel 匹配顺序：命名空间、同源 baseURL、官方供应商，并忽略非 chat 模型", () => {
  assert.equal(L.findCatalogModel(catalog, "proxy/gpt-5", {}).provider, "proxy");
  assert.equal(L.findCatalogModel(catalog, "gpt-5", { baseURL: "https://proxy.test/v1" }).provider, "proxy");
  assert.equal(L.findCatalogModel(catalog, "gpt-5", { baseURL: "https://example.test/v1" }).provider, "openai");
  assert.equal(L.findCatalogModel(catalog, "embed", {}), undefined);
  assert.equal(L.findCatalogModel(catalog, "missing", {}), undefined);
  assert.equal(L.findCatalogModel(catalog, "toString", {}), undefined);
});

test("fillModel 默认只补空白字段，勾选覆盖时才改写已填写的值", () => {
  const meta = L.catalogMetadata(catalog.openai["gpt-5"], "gpt-5");
  const model: ModelConfig = { id: "gpt-5", name: "我的名字", limit: { context: 123 }, variants: { high: { effort: "custom" } } };
  const written = L.fillModel(model, meta, false);
  assert.ok(written > 0);
  assert.equal(model.name, "我的名字");
  assert.equal(model.limit.context, 123);
  assert.equal(model.limit.output, 128000);
  assert.deepEqual(model.variants.high, { effort: "custom" });
  assert.deepEqual(Object.keys(model.variants).sort(), ["high", "low", "medium", "minimal"]);
  assert.deepEqual(model.modalities, { input: ["text", "image"], output: ["text"] });
  assert.equal(model.attachment, true);
  assert.equal(L.fillModel(model, meta, false), 0, "再次补全不应再有改动");
  L.fillModel(model, meta, true);
  assert.equal(model.name, "GPT-5");
  assert.equal(model.limit.context, 400000);
  assert.deepEqual(model.variants.high, { effort: "custom" }, "已有档位的内容在覆盖时也保留");
});

test("fillModel 覆盖时移除 catalog 没有的推理档位，非推理模型清空 variants", () => {
  const model = { variants: { low: {}, max: {} } };
  L.fillModel(model, L.catalogMetadata(catalog.openai["gpt-x"], "gpt-x"), true);
  assert.equal(model.variants, undefined);
  const other = { variants: { max: {} } };
  L.fillModel(other, L.catalogMetadata(catalog.anthropic["claude-x"], "claude-x"), true);
  assert.deepEqual(Object.keys(other.variants).sort(), ["high", "low", "medium", "minimal", "xhigh"], "未设为 null 的档位保留，xhigh 因显式声明而保留，max 被移除");
});

test("补全后的手动模型可被服务端接受并生成账户模型", async () => {
  const model = { id: "claude-x" };
  L.fillModel(model, L.catalogMetadata(catalog.anthropic["claude-x"], "claude-x"), false);
  const options = { providers: { main: { ...base, protocol: "anthropic", models: { smart: model } } } };
  assert.deepEqual(L.validateAll(options), []);
  assert.equal(await serverAccepts(options), true);
  const settings = providerSettings(options.providers.main, "main");
  const account = accountModels(settings, "main").smart;
  assert.equal(account.api.id, "claude-x");
  assert.equal(account.limit.context, 200000);
  assert.equal(account.capabilities.temperature, false);
  assert.equal(account.capabilities.attachment, true);
  assert.deepEqual(Object.keys(account.variants).sort(), ["high", "low", "medium", "minimal", "xhigh"]);
});

test("手动模型字段类型校验", () => {
  const bad = (model: PageObject) => L.validateAll(wrap({ ...base, models: { m: model } })).filter((e) => e.field === "models").map((e) => e.message);
  assert.deepEqual(bad({ name: "ok", limit: { context: 1, output: 0 }, cost: { input: 0.5, cache: { read: 1 } }, modalities: { input: ["text"] }, variants: {}, headers: { a: "b" } }), []);
  assert.equal(bad({ limit: { context: -1 } }).length, 1);
  assert.equal(bad({ limit: { context: 1.5 } }).length, 1);
  assert.equal(bad({ cost: { input: -1 } }).length, 1);
  assert.equal(bad({ cost: { cache: { write: "x" } } }).length, 1);
  assert.equal(bad({ tool_call: "yes" }).length, 1);
  assert.equal(bad({ modalities: { input: "text" } }).length, 1);
  assert.equal(bad({ variants: [] }).length, 1);
  assert.equal(bad({ headers: { a: 1 } }).length, 1);
  assert.equal(bad({ id: "" }).length, 1);
});

test("离线快照：结构有效，并与完整目录的补全结果一致", async () => {
  const code = readFileSync(new URL("../../page/catalog.js", import.meta.url), "utf8");
  const sandbox: { PiCatalog?: typeof PiCatalog } = {}; new Function("globalThis", code)(sandbox);
  const snap = sandbox.PiCatalog;
  assert.match(snap.generatedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Object.keys(snap.data).length > 10);
  // 快照只保留补全用到的字段：对同一模型，用快照与用完整条目得到的元数据必须相同。
  const full = { ...catalog.openai["gpt-5"], id: "gpt-5" };
  const slim = snap.data.openai?.["gpt-5"];
  assert.ok(slim, "快照应包含 openai/gpt-5");
  const fromSlim = L.catalogMetadata(L.findCatalogModel(snap.data, "gpt-5", { baseURL: "https://api.openai.com/v1" }), "gpt-5");
  assert.equal(fromSlim.name, "GPT-5");
  assert.equal(fromSlim.reasoning, true);
  assert.ok(fromSlim.limit.context > 0 && fromSlim.limit.output > 0);
  assert.ok(Object.keys(fromSlim.variants).length > 0);
  assert.equal(L.catalogMetadata(full, "gpt-5").cost.input, L.catalogMetadata(L.findCatalogModel({ openai: { "gpt-5": { ...full, ...slim } } }, "gpt-5", {}), "gpt-5").cost.input);
  assert.equal(L.findCatalogModel(snap.data, "gpt-5", { baseURL: "https://api.openai.com/v1" }).provider, "openai", "页面用 provider 显示补全来源");
  for (const [provider, models] of Object.entries(snap.data)) for (const m of Object.values(models)) assert.equal(m.provider, provider);
  for (const models of Object.values(snap.data)) for (const m of Object.values(models)) assert.ok(!("type" in m) && !("api" in m) && !("inputLimits" in m), "快照不应保留无关字段");
});

test("页面使用的 catalog 地址与服务端一致", () => {
  assert.equal(CATALOG_URL, L.CATALOG_URL);
  assert.deepEqual(LEVELS, L.LEVELS);
});

test("接管配置校验、顺序规则和派生模型与运行时一致", async () => {
  const takeover = (enable = true) => ({
    takeoverRouting: { enabled: enable, order: ["missing", "b", "a", "b"], metadata: { coder: { protocol: "chat", name: "Coder", tool_call: true, limit: { context: 1000 } } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" }, onlyA: {} } },
      b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
    },
  });
  const valid = takeover();
  assert.deepEqual(L.validateAll(valid), []);
  assert.equal(await serverAccepts(valid), true);
  assert.deepEqual(L.effectiveRouteOrder(valid.takeoverRouting.order, ["a", "b"]), ["b", "a"]);
  assert.deepEqual(L.takeoverDerived(valid), { coder: { providers: ["b", "a"], protocols: ["anthropic", "responses"] }, onlyA: { providers: ["a"], protocols: ["responses"] } });
  assert.deepEqual(L.takeoverProblems(valid.takeoverRouting, valid.providers), []);

  const invalid: TestOptions[] = [
    { ...valid, defaultTemplate: { gateway: { headers: { mode: "invalid" } } } },
    { ...valid, defaultTemplate: { gateway: { body: { fields: [" "] } } } },
    { ...valid, takeoverRouting: { enabled: "yes" } },
    { ...valid, takeoverRouting: { perProvider: "true" } },
    { ...valid, takeoverRouting: { enabled: true, provider: { id: "a" } } },
    { ...valid, takeoverRouting: { enabled: true, provider: { id: "bad/id" } } },
    { ...valid, takeoverRouting: { provider: { id: 42 } } },
    { ...valid, takeoverRouting: { enabled: true, metadata: { coder: { protocol: "bad" } } } },
    { ...valid, takeoverRouting: { enabled: true, metadata: { coder: { keys: ["x"] } } } },
    ...["coder", [], [" "], [42]].map(targets => ({ ...valid, takeoverRouting: { enabled: true, metadata: { coder: { targets } } } })),
    { ...valid, takeoverRouting: { enabled: true, order: "a" } },
    { ...valid, templates: { t: { takeoverRouting: {} } } },
  ];
  for (const options of invalid) {
    assert.notDeepEqual(L.validateAll(options), [], JSON.stringify(options.takeoverRouting ?? options.templates));
    assert.equal(await serverAccepts(options), false, JSON.stringify(options.takeoverRouting ?? options.templates));
  }
  const reserved = { ...valid, providers: { ...valid.providers, "advanced-provider": { baseURL: "https://c.example/v1", key: "kc", models: ["m"] } } };
  assert.ok(L.validateAll(reserved).some((error) => error.scope === "routes" && error.field === "takeoverRouting.provider.id"));
  assert.equal(await serverAccepts(reserved), false);
  const custom = { ...reserved, takeoverRouting: { enabled: true, provider: { id: "route_1" } } };
  assert.deepEqual(L.validateAll(custom), []);
  assert.equal(await serverAccepts(custom), true);
});

test("对外声明可修改公开供应商 ID，清空后恢复默认并保留名称", async () => {
  const page = await loadPage({ ...wrap(base), takeoverRouting: { enabled: true, provider: { name: "统一入口" } } });
  page.nav("路由管理").fire("click");
  page.byLabel("公开供应商 ID").fire("input", "my-route");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().takeoverRouting.provider, { id: "my-route", name: "统一入口" });
  page.byLabel("公开供应商 ID").fire("input", "");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().takeoverRouting.provider, { name: "统一入口" });
});

test("别名表仅显示手动项，两种模式均补全聚合和指定供应商目标，调整标签顺序后保留映射", async () => {
  const page = await loadPage({ takeoverRouting: { enabled: true }, providers: {
    main: { ...base, models: { coder: {} } }, other: { ...base, protocol: "chat" },
  } }, { fetch: async (url: string) => url === "api/takeover/catalog" ? Response.json({ models: {
    "other/org/chat": { sourceAlias: "org/chat", providers: ["other"] },
  } }) : undefined });
  page.nav("路由管理").fire("click");
  await page.settle();
  const table = page.byLabel("别名映射");
  assert.equal(table.tag, "table");
  assert.doesNotMatch(table.textContent, /coder|org\/chat/);
  page.byLabel("新增覆盖的公开模型别名").fire("input", "assistant");
  page.all().find(el => el.tag === "button" && el.textContent === "添加映射").fire("click");
  for (const mode of ["false", "true"]) {
    page.byLabel("分供应商路由").fire("change", mode);
    const list = page.byLabel("assistant 映射目标").attrs.list;
    assert.deepEqual(page.all().find(el => el.attrs.id === list).children.map(el => el.value).sort(), ["coder", "main/coder", "org/chat", "other/org/chat"]);
  }
  page.byLabel("assistant 映射目标").fire("change", "coder,other/org/chat,coder");
  page.byLabel("前移 assistant 映射目标 other/org/chat").fire("click");
  page.byLabel("assistant 元数据").fire("click");
  assert.match(page.byLabel("assistant 注册主协议").textContent, /推导（chat）/);
  page.byLabel("assistant 显示名称").fire("input", "助手");
  page.all().find(el => el.tag === "button" && el.textContent === "恢复推导声明").fire("click");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().takeoverRouting.metadata, { assistant: { targets: ["other/org/chat", "coder"] } });
  page.byLabel("删除映射 assistant").fire("click");
  await page.roots.save.fire("click");
  assert.equal(page.saved().takeoverRouting.metadata, undefined);
});

test("路由管理页始终显示，顶部开关启用接管并写回草稿", async () => {
  const modelOptions: TestOptions = {
    takeoverRouting: { enabled: true, order: ["a", "b"], metadata: { coder: { protocol: "chat", name: "Coder" } } },
    providers: {
      a: { name: "甲", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
      b: { name: "乙", protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
    },
  };
  const runtime: PageObject = { fetch: async (url: string) => {
    if (url === "api/takeover/catalog") return Response.json({ models: { coder: { providers: ["a", "b"], protocols: ["responses", "anthropic"], protocol: "chat" } } });
    throw new Error(`unexpected ${url}`);
  } };
  const page = await loadPage(modelOptions, runtime);
  assert.ok(page.nav("路由管理"));
  page.nav("路由管理").fire("click");
  assert.match(page.roots.main.textContent, /路由优先级/);
  page.byLabel("coder 元数据").fire("click");
  const toggle = page.byLabel("启用接管路由");
  assert.ok(toggle);
  assert.equal(toggle.children.find((option) => option.selected)?.value, "true");
  const lower = page.all().find((el) => el.attrs["aria-label"] === "降低 a 的优先级");
  assert.ok(lower);
  lower.fire("click");
  const nameInput = page.byLabel("coder 显示名称");
  assert.ok(nameInput);
  nameInput.fire("input", "Coder UI 2");
  assert.equal(page.byLabel("coder 显示名称").value, "Coder UI 2");
  page.byLabel("分供应商路由").fire("change", "true");
  assert.doesNotMatch(page.roots.main.textContent, /路由优先级/);
  assert.equal(page.byLabel("a/coder 映射目标"), undefined);
  page.byLabel("新增覆盖的公开模型别名").fire("input", "b/coder");
  page.all().find(el => el.tag === "button" && el.textContent === "添加映射").fire("click");
  page.byLabel("b/coder 元数据").fire("click");
  page.byLabel("b/coder 显示名称").fire("input", "乙模型");
  page.byLabel("分供应商路由").fire("change", "false");
  assert.match(page.roots.main.textContent, /路由优先级/);
  assert.equal(page.byLabel("b/coder 显示名称").value, "乙模型");
  page.byLabel("coder 元数据").fire("click");
  assert.equal(page.byLabel("coder 显示名称").value, "Coder UI 2");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().takeoverRouting.order, ["b", "a"]);

  const disabled = L.clone(modelOptions);
  (disabled.takeoverRouting as PageObject).enabled = false;
  const off = await loadPage(disabled, runtime);
  assert.ok(off.nav("路由管理"));
  off.nav("路由管理").fire("click");
  assert.match(off.roots.main.textContent, /路由优先级/);
  const offToggle = off.byLabel("启用接管路由");
  assert.ok(offToggle);
  assert.equal(offToggle.children.find((option) => option.selected)?.value, "false");
  const offLower = off.all().find((el) => el.attrs["aria-label"] === "降低 a 的优先级");
  assert.ok(offLower);
  offLower.fire("click");
  off.byLabel("启用接管路由").fire("change", "true");
  assert.equal(off.byLabel("启用接管路由").children.find((option) => option.selected)?.value, "true");
});

test("页面令牌因服务重启轮换后自动读取新令牌并重试配置请求", async () => {
  const runtime: PageObject = { token: "page-token-fixture", staleToken: true, fetch: async (url: string) => {
    if (url === "index.html") {
      runtime.token = "new-token";
      runtime.staleToken = false;
      return new Response('<meta name="page-token" content="new-token">', { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error(`unexpected ${url}`);
  } };
  const page = await loadPage(wrap({ ...base }), runtime);
  assert.doesNotMatch(page.roots.status.textContent, /失效/);
  assert.deepEqual(page.requests.map((entry) => entry.action), ["get"]);
  assert.equal(runtime.token, "new-token");
});

test("请求记录页展示成功与失败详情，支持结果、供应商、账号和关键字组合筛选", async () => {
  const page = await loadPage(wrap({ ...base, key: "secret-key" }), { overviewPage: true, fetch(url: string, init: RequestInit = {}) {
    if (url === "api/requests") return Response.json({ retentionHours: 1, requests: [
      { id: 1, success: false, eventId: "e1", providerId: "main", accountId: "key-1", at: Date.now(), method: "POST", url: "https://a.test/v1/responses", status: 200, contentType: "text/event-stream", error: "sse_error", errorMessage: "midstream failed",
        inboundHeaders: { "x-trace": "incoming" }, inboundBody: "before translation", gatewayStatus: 502,
        gatewayHeaders: { "x-result": "translated" }, gatewayBody: "gateway failure", requestHeaders: { authorization: "[REDACTED]" }, requestBody: "{\"input\":\"hello\"}", responseHeaders: { "content-type": "text/event-stream" }, responseBody: "data: boom" },
      { id: 2, success: false, eventId: "e2", providerId: "other", accountId: "key-2", at: Date.now(), method: "POST", url: "https://b.test/v1/responses", status: 502, contentType: "text/plain", error: "http_error", errorMessage: "bad gateway", requestHeaders: null, requestBody: null, responseHeaders: null, responseBody: "raw" },
      { id: 3, success: true, providerId: "main", accountId: "key-1", at: Date.now(), method: "POST", url: "https://a.test/v1/responses", status: 200, contentType: "application/json", error: "", errorMessage: null, requestBody: "hello", responseBody: "successful reply" },
      { id: 4, success: true, providerId: "expired", at: Date.now() - 3_600_001 },
    ] });
    return undefined;
  } });
  page.nav("请求记录").fire("click");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const text = page.roots.main.textContent;
  assert.match(text, /midstream failed/);
  assert.match(text, /bad gateway/);
  assert.ok(text.includes("请求记录 3 / 3 条"));
  assert.ok(text.includes("最近 1 小时"));
  assert.ok(text.includes("successful reply"));
  assert.ok(!text.includes("expired"));
  assert.doesNotMatch(text, /secret-key/);
  for (const part of ["入站请求", "出站请求", "上游响应", "网关响应", "incoming", "before translation", "hello", "data: boom", "translated", "gateway failure", "未记录此阶段的数据"])
    assert.ok(text.includes(part), part);
  page.byLabel("按结果筛选请求记录").fire("change", "success");
  assert.ok(page.roots.main.textContent.includes("请求记录 1 / 3 条"));
  assert.ok(!page.roots.main.textContent.includes("midstream failed"));
  page.byLabel("按结果筛选请求记录").fire("change", "failure");
  assert.ok(page.roots.main.textContent.includes("请求记录 2 / 3 条"));
  page.byLabel("按供应商筛选请求记录").fire("change", "main");
  page.byLabel("按账号筛选请求记录").fire("change", "key-1");
  page.byLabel("搜索请求记录").fire("input", "midstream");
  assert.ok(page.roots.main.textContent.includes("请求记录 1 / 3 条"));
  page.byLabel("搜索请求记录").fire("input", "missing");
  assert.ok(page.roots.main.textContent.includes("没有符合筛选的请求记录"));
});

test("概览先展示缓存，慢账号不阻塞其他余额，活跃轮询直接刷新且切换范围不请求余额", async () => {
  const slow = Promise.withResolvers<Response>();
  let tick!: () => void;
  let snapshots = 0, queries = 0;
  const page = await loadPage(wrap(base), { overviewPage: true,
    setInterval(fn, ms) { if (ms === 30000) tick = fn; return 1; },
    fetch(url, init) {
      if (url === "api/overview") {
        snapshots++;
        return Response.json({ accounts: ["slow", "fast"].map(keyId => ({
          providerId: "main", keyId, accountName: keyId, balanceEnabled: true,
          usage: { windows: [{ name: "缓存", balance: 9 }] },
        })) });
      }
      if (url === "api/usage/refresh") {
        queries++;
        if (JSON.parse(String(init.body)).keyId === "slow") return slow.promise;
        return Response.json({ windows: [{ name: "更新", balance: queries }] });
      }
      throw new Error(url);
    },
  });
  await nextTurn();
  assert.match(page.roots.main.textContent, /缓存: 9/);
  assert.match(page.roots.main.textContent, /更新: 2/);
  await page.all().find(el => el.attrs["aria-label"] === "请求统计时间范围")?.children[0].fire("click");
  assert.equal(snapshots, 1);
  tick();
  await nextTurn();
  assert.equal(queries, 3);
  assert.match(page.roots.main.textContent, /更新: 3/);
  slow.resolve(Response.json({ windows: [{ name: "迟到", balance: 4 }] }));
  await nextTurn();
  assert.match(page.roots.main.textContent, /迟到: 4/);
  page.window.dispatchEvent(new page.window.Event("magpie-hide"));
  tick();
  await nextTurn();
  assert.equal(snapshots, 2);
  page.window.dispatchEvent(new page.window.Event("magpie-show"));
  await nextTurn();
  assert.equal(queries, 5);
});
