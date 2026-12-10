import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { providerSlot } from "../lib/provider-plugin.js";
import "../page/logic.js";

const L = globalThis.AutocompactLogic;
const base = { baseURL: "https://example.test/v1", key: "k" };

// 服务端是否接受该配置（所有槽位逐一加载）。
async function serverAccepts(options) {
  try {
    const count = Object.keys(options.providers ?? {}).length;
    for (let slot = 0; slot < Math.max(count, 1); slot++) await providerSlot(slot, {}, options);
    return true;
  } catch { return false; }
}

const wrap = (provider, extra = {}) => ({ providers: { main: provider }, ...extra });

test("页面校验与服务端接受/拒绝结果一致", async () => {
  const cases = [
    wrap({ ...base }),
    wrap({ ...base, protocol: "chat", models: ["m"], maxMessages: 40, enablePack: false }),
    wrap({ ...base, protocol: "anthropic", enableSearch: true }),
    wrap({ ...base, baseURL: ["https://a.test/v1", "https://b.test/v1"], key: ["k1", "k2"] }),
    wrap({ ...base, models: { coder: { id: "x", limit: { context: 1000, output: 100 } } } }),
    wrap({ ...base, summary: { timeoutMs: 100, maxTokens: 0, model: "m" } }),
    wrap({ ...base, contextWindowPrompt: "窗口 {n}" }),
    wrap({ ...base, balance: true }),
    wrap({ ...base, balance: false }),
    wrap({ ...base, enabled: false, baseURL: "bad" }),
    wrap({ ...base }, { global: { maxMessages: 80 }, templates: { t: { timeoutMs: 30000 } } }),
    // 应被拒绝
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
    wrap({ ...base, protocol: "chat", enableAlphaSearch: true }),
    wrap({ ...base, protocol: "chat", enableWebSocket: true }),
    wrap({ ...base, protocol: "chat", enableSearch: true }),
    wrap({ ...base, models: [] }),
    wrap({ ...base, models: {} }),
    wrap({ ...base, models: [""] }),
    wrap({ ...base, key: [] }),
    wrap({ ...base, key: "k", apiKey: "other" }),
    wrap({ ...base, summary: { provider: "ghost" } }),
    wrap({ ...base, summary: { timeoutMs: 5 } }),
    wrap({ ...base, summary: { maxTokens: -2 } }),
    wrap({ ...base, contextWindowPrompt: "  " }),
    wrap({ ...base, templates: ["missing"] }),
    wrap({ ...base, diagnostics: "yes" }),
    wrap({ ...base, responses: { enabled: "no" } }),
  ];
  for (const options of cases) {
    const page = L.validateAll(options).length === 0;
    assert.equal(page, await serverAccepts(options), JSON.stringify(options));
  }
});

test("balance 布尔值在供应商、全局与模板中的页面校验和服务端一致", async () => {
  const placements = [
    (balance) => wrap({ ...base, balance }),
    (balance) => wrap({ ...base }, { global: { balance } }),
    (balance) => wrap({ ...base, templates: ["t"] }, { templates: { t: { balance } } }),
  ];
  for (const place of placements) {
    for (const balance of [undefined, true, false, null, "true", "false", 0, 1, {}, []]) {
      const options = place(balance);
      const expected = balance === undefined || typeof balance === "boolean";
      const errors = L.validateAll(options);
      assert.equal(errors.length === 0, expected, JSON.stringify(options));
      assert.equal(await serverAccepts(options), expected, JSON.stringify(options));
      if (!expected) assert.ok(errors.some((e) => e.field === "balance" && e.message === "必须是布尔值"));
    }
  }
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
  const options = { global: { baseURL: base.baseURL, key: "k" }, templates: { t: { maxMessages: 10 } }, providers: { main: { templates: ["t"] } } };
  assert.deepEqual(L.validateAll(options), []);
});

test("错误按作用域归属", () => {
  const options = { global: { maxMessages: -1 }, templates: { t: { timeoutMs: 1 } }, providers: { Bad: { ...base } } };
  const scopes = new Set(L.validateAll(options).map((e) => e.scope));
  assert.ok(scopes.has("global") && scopes.has("template:t") && scopes.has("provider:Bad"));
});

test("mergeConfig 与服务端合并语义一致：对象递归、数组整项替换", () => {
  const merged = L.mergeConfig({ a: { x: 1, y: [1] }, b: 1 }, { a: { y: [2, 3], z: 2 }, b: { c: 1 } });
  assert.deepEqual(merged, { a: { x: 1, y: [2, 3], z: 2 }, b: { c: 1 } });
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

test("页面使用的所有脚本都存在并被 HTML 引用", () => {
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  for (const file of ["logic.js", "app.js", "style.css"]) assert.match(html, new RegExp(file.replace(".", "\\.")));
  assert.ok(html.indexOf("logic.js") < html.indexOf("app.js"));
});

// ---------- 手动模型元数据与 pi catalog ----------
import { enrichModels } from "../lib/model-metadata.js";
import { accountModels, providerSettings } from "../lib/provider-config.js";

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
  const model = { id: "gpt-5", name: "我的名字", limit: { context: 123 }, variants: { high: { effort: "custom" } } };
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
  const bad = (model) => L.validateAll(wrap({ ...base, models: { m: model } })).filter((e) => e.field === "models").map((e) => e.message);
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
  const code = readFileSync(new URL("../page/catalog.js", import.meta.url), "utf8");
  const sandbox = {}; new Function("globalThis", code)(sandbox);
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
  const source = readFileSync(new URL("../lib/model-metadata.js", import.meta.url), "utf8");
  assert.ok(source.includes(`CATALOG_URL = "${L.CATALOG_URL}"`));
  assert.ok(source.includes(`LEVELS = ${JSON.stringify(L.LEVELS).replace(/,/g, ", ")}`));
});
