import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { configurations, providerSlot } from "../lib/provider-plugin.js";
import { runInNewContext } from "node:vm";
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

test("余额样式在供应商、全局与模板中的页面校验和服务端一致", async () => {
  const placements = [
    (balance) => wrap({ ...base, balance }),
    (balance) => wrap({ ...base }, { global: { balance } }),
    (balance) => wrap({ ...base, templates: ["t"] }, { templates: { t: { balance } } }),
  ];
  const valid = [undefined, true, false, "openai", "sub2api", "none"];
  const invalid = [null, "true", "false", "OpenAI", "", 0, 1, {}, []];
  for (const place of placements) for (const [values, expected] of [[valid, true], [invalid, false]]) for (const balance of values) {
    const options = place(balance);
    const errors = L.validateAll(options);
    assert.equal(errors.length === 0, expected, JSON.stringify(options));
    assert.equal(await serverAccepts(options), expected, JSON.stringify(options));
    if (!expected) assert.ok(errors.some((e) => e.field === "balance" && e.message === "必须是 openai、sub2api、none 或布尔值"));
  }
});

test("签到配置在供应商、全局与模板中的页面校验和服务端一致", async () => {
  const placements = [
    (checkin) => wrap({ ...base, checkin }),
    (checkin) => wrap({ ...base }, { global: { checkin } }),
    (checkin) => wrap({ ...base, templates: ["t"] }, { templates: { t: { checkin } } }),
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
    { type: "module", source: "./checkin.mjs", credential: "" },
    { type: "code", source: "return {};", credential: "custom-panel-jwt", preset: "ignored" },
    { type: "preset", preset: "xingchi", credential: "panel-refresh-token" },
    { type: "preset", preset: "omniai", credential: "web-refresh-token" },
    { type: "preset", preset: "apikey-casa", credential: "casa-refresh-token" },
    { type: "preset", preset: "agentrouter", credential: "user_session=test; logged_in=yes" },
    { type: "preset", preset: "xingchi", credential: " panel-refresh-token ", timeoutMs: 100 },
    { type: "preset", preset: "xingchi", credentials: ["first-refresh-token", "second-refresh-token"] },
    { type: "code", source: "return {};", credentials: ["first-jwt", "second-jwt"] },
    ...["module", "code"].flatMap((type) => ["", "custom-refresh"].map((refreshToken) => ({ type, source: "return {};", refreshToken }))),
    ...[null, false, 1, {}, [], "", "node:fs"].map((source) => ({ type: "preset", preset: "xingchi", credential: "panel-jwt", source })),
  ];
  const invalid = [null, true, 0, 1, "./checkin.mjs", [], {}, { timeoutMs: 15000 },
    { source: "./checkin.mjs" }, { type: "module" }, { type: "code" },
    { type: "other", source: "x" }, { type: false, source: "x" },
    ...[undefined, null, "", " \n ", 42, [], {}].map((source) => ({ type: "upload", source })),
    ...[undefined, null, "", " \n ", 42, [], {}].map((source) => ({ type: "code", source })),
    ...["https://example.test/checkin.mjs", "http://example.test/checkin.js", "data:text/javascript,export default 1", "node:fs", "file:///tmp/checkin.mjs", "ftp://example.test/checkin.js", "custom+module:x", "HTTPS://example.test/checkin.js", "C:relative.js"].map((source) => ({ type: "module", source })),
    ...[0, 99, -100, 100.5, "15000", true, null, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1].flatMap((timeoutMs) => [
      { type: "code", source: "return {};", timeoutMs }, { type: "preset", preset: "xingchi", credential: "panel-jwt", timeoutMs },
    ]),
    ...[undefined, null, "", "Xingchi", "other", 1, [], {}].map((preset) => ({ type: "preset", preset, credential: "panel-jwt" })),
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
  for (const place of placements) for (const [values, expected] of [[valid, true], [invalid, false]]) for (const checkin of values) {
    const options = place(checkin);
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
    [wrap({ ...base }, { global: { checkin: { type: "code", source: " " } } }), "global"],
    [wrap({ ...base, templates: ["t"] }, { templates: { t: { checkin: { type: "code", source: " " } } } }), "template:t"],
  ]) assert.ok(L.validateAll(options).some((e) => e.scope === scope && e.field === "checkin.source"));
});

test("签到按全局、模板顺序与供应商递归合并，并对合并后的字段交叉校验", async () => {
  const global = { checkin: { type: "module", source: "./checkin.mjs", timeoutMs: 45000 } };
  const templates = { code: { checkin: { type: "code" } }, body: { checkin: { source: "return { outcome: \"done\" };" } } };
  const options = wrap({ ...base, templates: ["code", "body"], checkin: { timeoutMs: 100 } }, { global, templates });
  const merged = L.mergedFor(options, options.providers.main);
  assert.deepEqual(merged.checkin, { type: "code", source: "return { outcome: \"done\" };", timeoutMs: 100 });
  assert.deepEqual(merged.checkin, configurations(options)[0].checkin);
  assert.deepEqual(global.checkin, { type: "module", source: "./checkin.mjs", timeoutMs: 45000 }, "合并不改写继承配置");
  const cases = [
    [options, true],
    [wrap({ ...base, checkin: { type: "code" } }, { global }), true],
    [wrap({ ...base, checkin: { timeoutMs: 100 } }, { global }), true],
    [wrap({ ...base, checkin: false }, { global }), true],
    [wrap({ ...base, checkin: { timeoutMs: 100 } }), false],
    [wrap({ ...base, checkin: {} }, { global: { checkin: false } }), false],
    [wrap({ ...base, templates: ["url"] }, { global, templates: { url: { checkin: { source: "https://example.test/x.mjs" } } } }), false],
    [wrap({ ...base, checkin: { type: "module" } }, { global: { checkin: { type: "code", source: "node:fs" } } }), false],
    [wrap({ ...base, checkin: { type: "code", source: "return {};" } }, { global: { checkin: false } }), true],
    [wrap({ ...base, enabled: false, checkin: { timeoutMs: 0 } }), true],
  ];
  for (const [config, expected] of cases) {
    assert.equal(L.validateAll(config).length === 0, expected, JSON.stringify(config));
    assert.equal(await serverAccepts(config), expected, JSON.stringify(config));
  }
  assert.ok(L.validateAll(cases[6][0]).some((e) => e.scope === "provider:main" && e.field === "checkin.source"), "URL 规则使用继承的 type");
});

test("签到模式切换共用 source，保留凭据和超时，关闭与重置遵循替换/删除约定", () => {
  const original = { type: "upload", source: "export default async function(ctx) { return {}; }", timeoutMs: 23000, credential: "panel-jwt", refreshToken: "refresh-token" };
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
  assert.deepEqual(L.checkinForMode({ type: "module", source: "./old.mjs", credential: "token" }, "custom"), { type: "code", source: "", credential: "token" });
  assert.equal(L.checkinForMode(code, "disabled"), false);
  assert.equal(L.checkinForMode(code, ""), undefined);
  const options = wrap({ ...base, checkin: L.checkinForMode(code, "disabled") }, { global: { checkin: original } });
  assert.equal(L.mergedFor(options, options.providers.main).checkin, false);
  L.setPath(options.providers.main, ["checkin"], L.checkinForMode(code, ""));
  assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, original);
  assert.equal(Object.hasOwn(options.providers.main, "checkin"), false);
});

test("预设签到允许分层补全，合并后检查预设、凭据和依赖 type 的 source", async () => {
  const global = { checkin: { type: "preset", preset: "xingchi", credential: "global-jwt", timeoutMs: 20000 } };
  const options = wrap({ ...base, templates: ["preset", "token"], checkin: { timeoutMs: 100 } }, {
    global: { checkin: { type: "module", source: "./local.mjs" } },
    templates: { preset: { checkin: { type: "preset", preset: "xingchi" } }, token: { checkin: { credential: "template-jwt" } } },
  });
  assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, configurations(options)[0].checkin);
  assert.equal(L.mergedFor(options, options.providers.main).checkin.credential, "template-jwt");
  for (const [config, expected] of [
    [options, true],
    [wrap({ ...base, checkin: { credential: "provider-jwt" } }, { global }), true],
    [wrap({ ...base, checkin: { source: null } }, { global }), true],
    [wrap({ ...base, checkin: { type: "code", source: "return {};", credential: "" } }, { global }), true],
    [wrap({ ...base, checkin: { credential: "" } }, { global }), false],
    [wrap({ ...base, checkin: { type: "preset", credential: "provider-jwt" } }), false],
    [wrap({ ...base, checkin: { type: "preset", preset: "xingchi" } }), false],
    [wrap({ ...base, checkin: { preset: "other" } }, { global }), false],
    [wrap({ ...base, checkin: { type: "module", source: "node:fs" } }, { global }), false],
    [wrap({ ...base, checkin: false }, { global }), true],
  ]) {
    assert.equal(L.validateAll(config).length === 0, expected, JSON.stringify(config));
    assert.equal(await serverAccepts(config), expected, JSON.stringify(config));
  }
  assert.deepEqual(L.validateLayer({ checkin: { type: "preset" } }, { partialCheckin: true }), []);
  assert.deepEqual(L.validateLayer({ checkin: { preset: "xingchi", credential: "layer-jwt" } }, { partialCheckin: true }), []);
  assert.deepEqual(L.validateLayer({ checkin: { type: "preset" } }).map((e) => e.field).sort(), ["checkin.credential", "checkin.preset"]);
});

test("预设从 credential 继承 refresh token，独立 refreshToken 不再满足凭据要求", async () => {
  const global = { checkin: { type: "preset", preset: "xingchi", credential: "global-refresh" } };
  const options = wrap({ ...base, templates: ["first", "second"], checkin: { timeoutMs: 100 } }, {
    global,
    templates: { first: { checkin: { credential: "first-refresh" } }, second: { checkin: { credential: "second-refresh" } } },
  });
  assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, {
    type: "preset", preset: "xingchi", credential: "second-refresh", timeoutMs: 100,
  });
  assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, configurations(options)[0].checkin);
  assert.equal(global.checkin.credential, "global-refresh", "合并不改写原始刷新令牌");
  const cases = [
    [options, true],
    [wrap({ ...base, checkin: { credential: "provider-refresh" } }, { global }), true],
    [wrap({ ...base, checkin: { credential: "" } }, { global }), false],
    [wrap({ ...base, checkin: { type: "preset", preset: "xingchi", refreshToken: "legacy-refresh" } }), false],
    [wrap({ ...base, checkin: { refreshToken: "unused-legacy-refresh" } }, { global }), true],
    [wrap({ ...base, checkin: { refreshToken: "" } }, { global: { checkin: { type: "module", source: "./custom.mjs", refreshToken: "global-refresh" } } }), true],
    [wrap({ ...base, checkin: false }, { global }), true],
  ];
  for (const [config, expected] of cases) {
    assert.equal(L.validateAll(config).length === 0, expected, JSON.stringify(config));
    assert.equal(await serverAccepts(config), expected, JSON.stringify(config));
  }
  for (const checkin of [{ credential: "refresh-only" }, { type: "preset", credential: "" }, { type: "preset", refreshToken: "" }]) {
    assert.deepEqual(L.validateLayer({ checkin }, { partialCheckin: true }), [], "图层不提前要求凭据，允许从其他图层补全");
  }
  for (const type of [undefined, "preset", "module", "code"]) {
    assert.deepEqual(L.validateLayer({ checkin: { type, refreshToken: null } }, { partialCheckin: true }).map((e) => e.field), ["checkin.refreshToken"]);
  }
  assert.ok(L.validateAll(cases[2][0]).some((e) => e.scope === "provider:main" && e.field === "checkin.credential"));
});

test("浏览器签到校验不编译、执行用户代码或导入本地模块", () => {
  const sandbox = { URL, Function() { throw new Error("不能编译代码"); }, eval() { throw new Error("不能执行代码"); } };
  runInNewContext(readFileSync(new URL("../page/logic.js", import.meta.url), "utf8"), sandbox, {
    importModuleDynamically() { throw new Error("不能导入模块"); },
  });
  for (const checkin of [
    { type: "module", source: "./does-not-exist.mjs", credential: "panel-jwt" },
    { type: "preset", preset: "xingchi", credential: "panel-jwt", source: "globalThis.executed = true;" },
    { type: "upload", source: "globalThis.executed = true; export default async function(ctx) {}" },
    { type: "code", source: "globalThis.executed = true; throw new Error('must not run');" },
    { type: "code", source: "return await (" },
    { type: "code", source: "export default async function(ctx) {}" },
    { type: "code", source: "async (ctx) => { return {}; }" },
  ]) assert.equal(sandbox.AutocompactLogic.validateAll(wrap({ ...base, checkin })).length, 0, "浏览器只检查非空文本，不做 JS 语法分析");
  assert.equal(sandbox.executed, undefined);
});

// 最小 DOM 驱动真实 app.js 的控件事件；不加载或执行用户签到代码。
async function loadPage(options) {
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.events = {}; this.text = ""; this.className = ""; this.scrollTop = 0; this.dataset = {}; this.classList = { toggle() {}, add() {}, remove() {} }; }
    set innerHTML(value) { this.html = String(value); this.children = []; }
    get innerHTML() { return this.html ?? ""; }
    append(...nodes) { for (const node of nodes) { node.parentElement = this; this.children.push(node); } }
    replaceChildren(...nodes) { this.children = []; this.text = ""; this.append(...nodes); }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    addEventListener(name, handler) { this.events[name] = handler; }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return this.text + this.children.map((node) => node.textContent).join(""); }
    fire(name, value) { if (value !== undefined) this.value = value; return this.events[name]?.({ target: this, currentTarget: this }); }
  }
  const roots = Object.fromEntries(["sidebar", "main", "status", "save", "revert"].map((id) => [id, new Element("div")]));
  let saved;
  const sandbox = { URL, Node: Element, AutocompactLogic: L, setTimeout, clearTimeout,
    addEventListener() {}, window: { scrollTo() {} },
    document: { getElementById: (id) => roots[id], createElement: (tag) => new Element(tag), createTextNode: (text) => { const el = new Element("#text"); el.textContent = text; return el; } },
    magpie: { ready: Promise.resolve(), options: { get: async () => options, set: async (value) => { saved = L.clone(value); return value; } } },
  };
  await runInNewContext(readFileSync(new URL("../page/app.js", import.meta.url), "utf8"), sandbox);
  assert.doesNotMatch(roots.status.textContent, /初始化失败/);
  const all = (root = roots.main) => [root, ...root.children.flatMap((child) => all(child))];
  const byLabel = (label) => all().find((el) => el.attrs["aria-label"] === label);
  const field = (label) => all().find((el) => el.children[0]?.className === "field-head" && el.children[0].children[0]?.textContent === label);
  const nav = (name) => all(roots.sidebar).find((el) => el.tag === "button" && el.children.some((child) => child.className === "nav-label" && child.textContent === name));
  const json = () => { nav("JSON 源码").fire("click"); return JSON.parse(all().find((el) => el.attrs.id === "json").value); };
  return { roots, all, byLabel, field, nav, json, saved: () => saved };
}


test("全局和模板显示完整公共配置并正确呈现继承值", async () => {
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, {
    global: { baseURL: "https://global.example/v1", maxMessages: 80, diagnostics: true, compactionTargetRatio: 0.7,
      responses: { enabled: false, timeoutMs: 9000 } },
    templates: { t: { maxMessages: 40 } },
  }));
  const checkFields = () => {
    for (const label of ["Base URL", "密钥", "模型列表", "消息数上限", "诊断日志", "启用原生压缩", "单次尝试超时（ms）"]) {
      assert.ok(page.field(label), `${label} 字段应出现在完整表单中`);
    }
  };
  page.nav("全局设置").fire("click");
  checkFields();
  assert.equal(page.byLabel("Base URL"), undefined, "Base URL 使用自定义列表控件");
  assert.equal(page.field("消息数上限").children.find((el) => el.tag === "input").value, 80);
  page.nav("t").fire("click");
  checkFields();
  assert.equal(page.field("消息数上限").children.find((el) => el.tag === "input").value, 40);
  assert.equal(page.field("压缩目标比例").children.find((el) => el.tag === "input").attrs.placeholder, "继承：0.7");
  const selected = (label) => page.all(page.field(label)).find((el) => el.tag === "select").children.find((option) => option.selected);
  assert.equal(selected("诊断日志").textContent, "继承（开启）");
  assert.equal(selected("启用原生压缩").textContent, "继承（关闭）");
  assert.equal(page.field("单次尝试超时（ms）").children.find((el) => el.tag === "input").attrs.placeholder, "继承：9000");
  page.nav("main").fire("click");
  assert.equal(page.field("消息数上限").children.find((el) => el.tag === "input").attrs.placeholder, "继承：40", "供应商解析到所引用模板的有效继承值");
  assert.equal(page.field("压缩目标比例").children.find((el) => el.tag === "input").attrs.placeholder, "继承：0.7", "供应商同时继承全局未被模板覆盖的字段");
});

test("余额样式 UI 支持全局、模板、供应商继承/覆盖/重置并保存字符串选项", async () => {
  const defaultPage = await loadPage(wrap({ ...base }));
  assert.equal(defaultPage.byLabel("余额显示").children.find((option) => option.selected).textContent, "继承（OpenAI style）");

  const page = await loadPage(wrap({ ...base, templates: ["t"] }, {
    global: { balance: "openai" }, templates: { t: { balance: "sub2api" } },
  }));
  const selected = (select) => select.children.find((option) => option.selected);
  const select = () => page.byLabel("余额显示");
  assert.equal(selected(select()).value, "", "供应商使用继承项而不是写入模板值");
  assert.equal(selected(select()).textContent, "继承（Sub2API style）", "供应商继承模板值");
  assert.deepEqual(select().children.slice(1, 4).map((option) => option.textContent), ["OpenAI style", "Sub2API style", "不获取"]);

  select().fire("change", "none");
  await page.roots.save.fire("click");
  assert.equal(page.saved().providers.main.balance, "none");
  page.field("余额显示").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(selected(select()).value, "", "供应商重置后恢复模板继承");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().providers.main, "balance"), false);

  page.nav("t").fire("click");
  assert.equal(selected(select()).value, "sub2api");
  page.field("余额显示").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(selected(select()).value, "");
  assert.equal(selected(select()).textContent, "继承（OpenAI style）", "模板界面继承全局值");
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().templates.t, "balance"), false);

  page.nav("全局设置").fire("click");
  assert.equal(selected(select()).value, "openai");
  select().fire("change", "none");
  await page.roots.save.fire("click");
  assert.equal(page.saved().global.balance, "none");
  page.nav("t").fire("click");
  assert.equal(selected(select()).textContent, "继承（不获取）");
  page.nav("main").fire("click");
  assert.equal(selected(select()).textContent, "继承（不获取）", "供应商继承模板和全局更新后的配置");
});

test("旧余额布尔值显示等效选项且未编辑保存时保留原值", async () => {
  const enabled = await loadPage(wrap({ ...base, balance: true }));
  const selectedEnabled = enabled.byLabel("余额显示").children.find((option) => option.selected);
  assert.equal(selectedEnabled.value, "openai");
  await enabled.roots.save.fire("click");
  assert.equal(enabled.saved().providers.main.balance, true, "未编辑时不迁移旧值");
  enabled.byLabel("余额显示").fire("change", "sub2api");
  await enabled.roots.save.fire("click");
  assert.equal(enabled.saved().providers.main.balance, "sub2api");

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
  assert.match(page.roots.status.textContent, /openai、sub2api、none 或布尔值/);
});

test("签到 UI 切换预设/自定义保留 source、凭据、刷新令牌和超时，关闭恢复草稿，重置恢复继承", async () => {
  const inherited = { type: "upload", source: "export default async function(ctx) { return {}; }", timeoutMs: 25000, credential: "global-jwt", refreshToken: "global-refresh" };
  const page = await loadPage(wrap({ ...base }, { global: { checkin: inherited } }));
  assert.equal(page.byLabel("模块代码（source）").value, inherited.source);
  assert.ok(page.byLabel("签到方式").children.find((el) => el.value === "" && el.selected));
  assert.deepEqual(page.byLabel("签到方式").children.map((el) => el.value), ["", "disabled", "preset", "custom"]);
  assert.match(page.roots.main.textContent, /不是沙箱/);
  assert.match(page.roots.main.textContent, /不会自动添加认证/);
  assert.match(page.roots.main.textContent, /ctx.credential/);
  assert.match(page.roots.main.textContent, /ctx.refreshToken/);
  assert.match(page.roots.main.textContent, /未配置时为空字符串/);
  assert.match(page.roots.main.textContent, /自定义签到不会自动刷新/);
  for (const [label, value] of [["签到凭据（credential）", inherited.credential], ["刷新令牌（refreshToken）", inherited.refreshToken]]) {
    const input = page.byLabel(label);
    assert.equal(input.attrs.type, "password");
    assert.equal(input.attrs.autocomplete, "off");
    assert.equal(input.value, value);
    assert.equal(page.roots.main.textContent.includes(value), false, "继承令牌不出现在提示文本中");
  }
  page.byLabel("签到方式").fire("change", "custom");
  page.byLabel("自定义方式").fire("change", "code");
  const body = "return { outcome: \"done\", message: \"<img src=x>\" };";
  page.byLabel("异步函数体（source）").fire("input", body);
  page.byLabel("签到凭据（credential）").fire("input", "latest-jwt");
  page.byLabel("刷新令牌（refreshToken）").fire("input", "latest-refresh");
  page.field("签到超时（ms）").children.find((el) => el.tag === "input").fire("input", "1234");
  page.byLabel("自定义方式").fire("change", "upload");
  assert.equal(page.byLabel("模块代码（source）").value, body, "不丢失未重新渲染的最新输入");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, "latest-refresh");
  page.byLabel("自定义方式").fire("change", "code");
  page.byLabel("签到方式").fire("change", "preset");
  assert.equal(page.byLabel("异步函数体（source）"), undefined);
  assert.equal(page.byLabel("签到凭据（credential）").value, "latest-jwt");
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
  assert.ok(page.byLabel("签到预设").children.find((el) => el.value === "xingchi" && el.selected));
  assert.match(page.roots.main.textContent, /签到\+抽奖\+盲盒/);
  assert.match(page.roots.main.textContent, /credential 直接填写网页 refresh token/);
  assert.match(page.roots.main.textContent, /私有签到状态，不回写原始配置/);
  assert.match(page.roots.main.textContent, /refresh token 失效需手动更新/);
  assert.match(page.roots.main.textContent, /不是 API key/);
  assert.doesNotMatch(page.roots.main.textContent, /不刷新凭据|不会自动登录或刷新/);
  page.byLabel("签到方式").fire("change", "disabled");
  assert.equal(page.byLabel("签到凭据（credential）"), undefined);
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
  page.byLabel("签到方式").fire("change", "custom");
  assert.equal(page.byLabel("异步函数体（source）").value, body, "恢复上次的自定义 code 子模式");
  assert.equal(page.byLabel("签到凭据（credential）").value, "latest-jwt");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, "latest-refresh");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "code", source: body, timeoutMs: 1234, credential: "latest-jwt", refreshToken: "latest-refresh", preset: "xingchi" });
  assert.equal(page.all().some((el) => el.tag === "img"), false, "源码只显示为文本");
  page.field("签到方式").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(page.byLabel("模块代码（source）").value, inherited.source);
  assert.equal(page.byLabel("签到凭据（credential）").value, inherited.credential);
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, inherited.refreshToken);
  assert.equal(Object.hasOwn(page.json().providers.main, "checkin"), false);
});

test("上传签到模块只读文件文本，保存代码并对源码转义高亮", async () => {
  const page = await loadPage(wrap({ ...base }));
  page.byLabel("签到方式").fire("change", "custom");
  const source = "// <img src=x>\nexport default async function(ctx) { return { outcome: 'done' }; }";
  const input = page.byLabel("上传签到文件");
  input.files = [{ name: "checkin.MJS", text: async () => `﻿${source}` }];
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

test("新建 Xingchi 预设在 credential 填写 refresh token，重置清除旧草稿", async () => {
  const page = await loadPage(wrap({ ...base }));
  page.byLabel("签到方式").fire("change", "preset");
  assert.equal(page.byLabel("本地模块路径（source）"), undefined);
  assert.equal(page.byLabel("自定义方式"), undefined);
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
  assert.match(page.field("签到凭据（credential）").textContent, /Xingchi 网页 refresh token，必填/);
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  page.byLabel("签到凭据（credential）").fire("input", " \t ");
  await page.roots.save.fire("click");
  assert.equal(page.saved(), undefined);
  page.byLabel("签到凭据（credential）").fire("input", "new-refresh-token");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "preset", preset: "xingchi", credential: "new-refresh-token" });
  page.byLabel("签到方式").fire("change", "disabled");
  page.field("签到方式").children[0].children.find((el) => el.tag === "button").fire("click");
  page.byLabel("签到方式").fire("change", "preset");
  assert.equal(page.byLabel("签到凭据（credential）").value, "", "整项重置不恢复已清除的旧凭据草稿");
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
});

test("OmniAI 预设使用 credential 作为 refresh token 并隐藏独立刷新令牌字段", async () => {
  const page = await loadPage(wrap({ ...base, checkin: { type: "preset", preset: "omniai", credential: "web-refresh-token" } }));
  assert.ok(page.byLabel("签到预设").children.find((el) => el.value === "omniai" && el.selected));
  assert.equal(page.byLabel("签到凭据（credential）").value, "web-refresh-token");
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
  assert.match(page.roots.main.textContent, /OmniAI 网页 refresh token，必填/);
  assert.match(page.roots.main.textContent, /过期续期由预设自动处理/);
  page.byLabel("签到凭据（credential）").fire("input", "updated-refresh-token");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "preset", preset: "omniai", credential: "updated-refresh-token" });
  assert.deepEqual(L.validateAll(page.saved()), []);
});

test("apikey.casa 预设在配置页使用网页 refresh token 凭据", async () => {
  const page = await loadPage(wrap({ ...base, checkin: { type: "preset", preset: "apikey-casa", credential: "casa-refresh-token" } }));
  assert.ok(page.byLabel("签到预设").children.find((el) => el.value === "apikey-casa" && el.selected));
  assert.equal(page.byLabel("签到凭据（credential）").value, "casa-refresh-token");
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
  assert.match(page.roots.main.textContent, /apikey\.casa 网页 refresh token，必填/);
  assert.match(page.roots.main.textContent, /明确 401 时刷新并重试一次/);
  page.byLabel("签到凭据（credential）").fire("input", "updated-casa-refresh-token");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "preset", preset: "apikey-casa", credential: "updated-casa-refresh-token" });
  assert.deepEqual(L.validateAll(page.saved()), []);
});

test("Zenshi 预设显示网页 Cookie 说明并保存有效配置", async () => {
  const page = await loadPage(wrap({ ...base, checkin: { type: "preset", preset: "zenshi", credential: "zenshi_session=0123456789abcdef" } }));
  const selector = page.byLabel("签到预设");
  assert.ok(selector.children.find((option) => option.value === "zenshi" && option.selected));
  assert.match(page.field("签到凭据（credential）").textContent, /Zenshi 网页 Cookie/);
  assert.match(page.roots.main.textContent, /北京时间日界限的本地防重标记/);
  assert.match(page.roots.main.textContent, /最多开启 20 次免费宝箱机会/);
  assert.equal(page.byLabel("刷新令牌（refreshToken）"), undefined);
  assert.deepEqual(L.validateAll(page.json()), []);
});

test("AgentRouter 预设显示 GitHub Cookie 说明并支持多个 Cookie，无 userId 字段", async () => {
  const first = "user_session=first; logged_in=yes", second = "user_session=second; logged_in=yes";
  const page = await loadPage(wrap({ ...base, checkin: { type: "preset", preset: "agentrouter", credential: first } }));
  const selector = page.byLabel("签到预设");
  assert.ok(selector.children.find((option) => option.value === "agentrouter" && option.selected));
  assert.match(page.roots.main.textContent, /没有独立签到接口/);
  assert.match(page.roots.main.textContent, /不校验 GitHub 账号与当前 AgentRouter 账号/);
  assert.match(page.field("签到凭据（credential）").textContent, /GitHub 登录 Cookie/);
  assert.equal(page.byLabel("本站用户 ID"), undefined);
  const form = page.field("签到凭据（credential）").children.find((child) => child.className === "list");
  form.children.at(-1).fire("click");
  page.byLabel("签到凭据（credential） 2").fire("input", second);
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, { type: "preset", preset: "agentrouter", credentials: [first, second] });
  assert.deepEqual(L.validateAll(page.saved()), []);
});

test("旧单个签到凭据自动显示为表单行并可扩展为多个账号", async () => {
  const page = await loadPage(wrap({ ...base, checkin: { type: "preset", preset: "xingchi", credential: "legacy-refresh" } }));
  assert.equal(page.byLabel("签到凭据（credential）").value, "legacy-refresh");
  const form = page.field("签到凭据（credential）");
  assert.equal(form.children.find((child) => child.className === "list").children.at(-1).textContent, "添加签到凭据");
  form.children.find((child) => child.className === "list").children.at(-1).fire("click");
  page.byLabel("签到凭据（credential） 2").fire("input", "second-refresh");
  await page.roots.save.fire("click");
  assert.deepEqual(page.saved().providers.main.checkin, {
    type: "preset", preset: "xingchi", credentials: ["legacy-refresh", "second-refresh"],
  });
});


test("签到凭据空字符串覆盖继承，嵌套重置恢复继承，预设和自定义草稿按图层隔离", async () => {
  const global = { checkin: { type: "preset", preset: "xingchi", credential: "global-panel-jwt" } };
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, { global, templates: { t: {} } }));
  page.nav("t").fire("click");
  assert.equal(page.byLabel("签到凭据（credential）").value, global.checkin.credential);
  page.byLabel("签到凭据（credential）").fire("input", "template-panel-jwt");
  page.byLabel("签到方式").fire("change", "custom");
  page.byLabel("自定义方式").fire("change", "code");
  page.byLabel("异步函数体（source）").fire("input", "globalThis.executed = true; throw new Error('must not run');");
  page.byLabel("签到凭据（credential）").fire("input", "");
  await page.roots.save.fire("click");
  assert.equal(page.saved().templates.t.checkin.credential, "", "不能将空字符串当成删除，否则会泄漏继承凭据给脚本");
  assert.equal(L.mergedFor(page.saved(), page.saved().providers.main).checkin.credential, "");
  page.field("签到凭据（credential）").children[0].children.find((el) => el.tag === "button").fire("click");
  assert.equal(page.byLabel("签到凭据（credential）").value, global.checkin.credential);
  await page.roots.save.fire("click");
  assert.equal(Object.hasOwn(page.saved().templates.t.checkin, "credential"), false);
  page.byLabel("签到方式").fire("change", "disabled");
  page.nav("全局设置").fire("click");
  assert.equal(page.byLabel("签到凭据（credential）").value, global.checkin.credential);
  assert.equal(page.byLabel("自定义方式"), undefined);
  page.nav("t").fire("click");
  page.byLabel("签到方式").fire("change", "custom");
  assert.equal(page.byLabel("签到凭据（credential）").value, global.checkin.credential);
  assert.match(page.byLabel("异步函数体（source）").value, /must not run/);
  page.byLabel("签到方式").fire("change", "preset");
  await page.roots.save.fire("click");
  assert.equal(page.saved().templates.t.checkin.credential, global.checkin.credential);
  assert.equal(page.saved().templates.t.checkin.type, "preset");
  assert.equal(page.saved().global.checkin.credential, global.checkin.credential);
});

test("刷新令牌空字符串覆盖继承，嵌套重置恢复继承，草稿按图层隔离", async () => {
  const global = { checkin: { type: "code", source: "return {};", refreshToken: "global-refresh-token" } };
  const page = await loadPage(wrap({ ...base, templates: ["t"] }, { global, templates: { t: {} } }));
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
  page.nav("全局设置").fire("click");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  page.nav("t").fire("click");
  page.byLabel("签到方式").fire("change", "custom");
  assert.equal(page.byLabel("刷新令牌（refreshToken）").value, global.checkin.refreshToken);
  page.byLabel("签到方式").fire("change", "custom");
  await page.roots.save.fire("click");
  assert.equal(page.saved().templates.t.checkin.refreshToken, global.checkin.refreshToken);
  assert.equal(page.saved().global.checkin.refreshToken, global.checkin.refreshToken);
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
    global: { checkin: { type: "upload", source: "export default async function(ctx) { return {}; }", timeoutMs: 15000 } }, templates: { t: {} },
  }));
  page.nav("全局设置").fire("click");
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

test("插件与配置页使用高级供应商名称，顶栏随页面滚动", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../page/style.css", import.meta.url), "utf8");
  assert.equal(pkg.name, "magpie-advanced-provider");
  assert.equal(pkg.magpie.name, "高级供应商");
  assert.equal(pkg.magpie.page.title, "高级供应商");
  assert.equal(pkg.magpie.page.titles.zh, "高级供应商");
  assert.equal(pkg.magpie.page.titles.en, "Advanced Provider");
  assert.match(html, /<title>高级供应商<\/title>/);
  assert.match(html, /<h1>高级供应商<\/h1>/);
  for (const rule of css.matchAll(/\.topbar\s*\{([^}]+)\}/g)) {
    assert.doesNotMatch(rule[1], /position\s*:\s*(sticky|fixed)|\btop\s*:|z-index\s*:/);
  }
  assert.match(css, /\.sidebar\s*\{[^}]*top:\s*0;[^}]*max-height:\s*100vh;/);
  for (const id of ["status", "save", "revert"]) assert.ok(html.includes(`id="${id}"`));
});

test("插件图标引用随包发布的 logo.svg", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
  assert.ok(pkg.files.includes("logo.svg"));
  const svg = readFileSync(new URL("../logo.svg", import.meta.url), "utf8");
  assert.equal(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8"), svg);
  assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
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
