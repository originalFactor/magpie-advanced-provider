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
