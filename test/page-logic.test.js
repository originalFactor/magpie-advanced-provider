import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { configurations, providerSlot } from "../lib/provider-plugin.js";
import { providerAccounts } from "../lib/provider-config.js";
import { presetLoaders } from "../lib/checkin/registry.generated.js";
import { runInNewContext } from "node:vm";
import "../page/presets.generated.js";
import "../page/logic.js";
const L = globalThis.AutocompactLogic;
const base = { baseURL: "https://example.test/v1", key: "k" };
// 服务端是否接受该配置（所有槽位逐一加载）。
async function serverAccepts(options) {
    try {
        const count = Object.keys(options.providers ?? {}).length;
        for (let slot = 0; slot < Math.max(count, 1); slot++)
            await providerSlot(slot, {}, options);
        return true;
    }
    catch {
        return false;
    }
}
const wrap = (provider, extra = {}) => ({ providers: { main: provider }, ...extra });
test("页面校验与服务端接受/拒绝结果一致", async () => {
    const cases = [
        wrap({ ...base }),
        wrap({ ...base, protocol: "chat", models: ["m"], maxMessages: 40, enablePack: false }),
        wrap({ ...base, protocol: "anthropic", enableSearch: true }),
        wrap({ ...base, baseURL: ["https://a.test/v1", "https://b.test/v1"], key: ["k1", "k2"] }),
        wrap({ ...base, key: ["k1", { key: "k2", cred: "cred2" }, { id: "pool1", name: "Pool 1", keys: ["k3", { key: "k4", cred: "cred4" }] }] }),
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
        wrap({ ...base, key: "k", keyPools: { old: ["legacy"] } }),
        wrap({ ...base, models: { coder: { keyPools: "old" } } }),
        wrap({ ...base, summary: { provider: "ghost" } }),
        wrap({ ...base, summary: { timeoutMs: 5 } }),
        wrap({ ...base, summary: { maxTokens: -2 } }),
        wrap({ ...base, contextWindowPrompt: "  " }),
        wrap({ ...base, templates: ["missing"] }),
        wrap({ ...base, diagnostics: "yes" }),
        ...[0, 1, 1.5, 8760, 8761, "24"].map((diagnosticsRetentionHours) => wrap({ ...base, diagnosticsRetentionHours })),
        wrap({ ...base, responses: { enabled: "no" } }),
    ];
    for (const options of cases) {
        const page = L.validateAll(options).length === 0;
        assert.equal(page, await serverAccepts(options), JSON.stringify(options));
    }
});
test("balance_key 仅在账号和池绑定中接受令牌或 JSON 对象字符串", async () => {
    const placements = [
        (balance_key) => wrap({ ...base, key: { key: "api", balance_key } }),
        (balance_key) => wrap({ ...base, apiKey: { key: "api", balance_key }, key: undefined }),
        (balance_key) => wrap({ ...base, key: { keys: ["api"], balance_key } }),
        (balance_key) => wrap({ ...base, key: { keys: [{ key: "api", balance_key }] } }),
        (balance_key) => wrap({ baseURL: base.baseURL }, { global: { key: { key: "api", balance_key } } }),
        (balance_key) => wrap({ baseURL: base.baseURL, templates: ["t"] }, { templates: { t: { key: { keys: [{ key: "api", balance_key }] } } } }),
    ];
    const valid = ["balance", "  legacy  ", JSON.stringify({ key: "token" }),
        JSON.stringify({ key: "token", user_id: 42 }), JSON.stringify({ key: "token", user_id: " 0042 ", metadata: { keep: true } }),
        JSON.stringify({ key: "token", user_id: "9007199254740991" })];
    const invalid = [1, {}, [], ["valid"], { key: "token" }, "{broken", " {} ",
        JSON.stringify({ key: " " }), JSON.stringify({ key: 1 }),
        ...[0, -1, 1.5, 9007199254740992, "0", "000", "-1", "1.5", "1e2", "", " ", "9007199254740992", null, true, {}, []].map((user_id) => JSON.stringify({ key: "token", user_id }))];
    for (const place of placements)
        for (const [values, accepted] of [[valid, true], [invalid, false]])
            for (const balance_key of values) {
                const options = place(balance_key);
                assert.equal(L.validateAll(options).length === 0, accepted, JSON.stringify(options));
                assert.equal(await serverAccepts(options), accepted, JSON.stringify(options));
            }
});
test("配置级 balance_key 拒绝并提示迁移到账号对象，包括未引用模板", async () => {
    for (const options of [
        wrap({ ...base, balance_key: "old" }),
        wrap({ ...base, enabled: false, balance_key: "old" }),
        wrap({ ...base }, { global: { balance_key: "old" } }),
        wrap({ ...base }, { templates: { unused: { balance_key: "old" } } }),
    ]) {
        assert.ok(L.validateAll(options).some((error) => error.field === "balance_key" && /迁移.*账号对象/.test(error.message)));
        assert.equal(await serverAccepts(options), false);
    }
});
test("余额样式在供应商、全局与模板中的页面校验和服务端一致", async () => {
    const placements = [
        (balance) => wrap({ ...base, balance }),
        (balance) => wrap({ ...base }, { global: { balance } }),
        (balance) => wrap({ ...base, templates: ["t"] }, { templates: { t: { balance } } }),
    ];
    const valid = [undefined, true, false, "openai", "sub2api", "newapi", "none"];
    const invalid = [null, "true", "false", "OpenAI", "", 0, 1, {}, []];
    for (const place of placements)
        for (const [values, expected] of [[valid, true], [invalid, false]])
            for (const balance of values) {
                const options = place(balance);
                const errors = L.validateAll(options);
                assert.equal(errors.length === 0, expected, JSON.stringify(options));
                assert.equal(await serverAccepts(options), expected, JSON.stringify(options));
                if (!expected)
                    assert.ok(errors.some((e) => e.field === "balance" && e.message === "必须是 openai、sub2api、newapi、anyrouter、none 或布尔值"));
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
        ...Object.keys(presetLoaders).map((preset) => ({ type: "preset", preset })),
        { type: "preset", preset: "xingchi", timeoutMs: 100 },
        ...["module", "code"].flatMap((type) => ["", "custom-refresh"].map((refreshToken) => ({ type, source: "return {};", refreshToken }))),
        ...[null, false, 1, {}, [], "", "node:fs"].map((source) => ({ type: "preset", preset: "xingchi", source })),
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
    for (const place of placements)
        for (const [values, expected] of [[valid, true], [invalid, false]])
            for (const checkin of values) {
                const options = place(checkin);
                if (expected && typeof checkin === "object" && checkin && "type" in checkin && checkin.type === "preset") {
                    const anyRouter = "preset" in checkin && checkin.preset === "anyrouter";
                    if (anyRouter)
                        options.providers.main.baseURL = "https://anyrouter.top/v1";
                    options.providers.main.key = { key: "k", cred: anyRouter ? JSON.stringify({ username: "alice", secret: "fixture" }) : "preset-cred" };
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
        [wrap({ ...base }, { global: { checkin: { type: "code", source: " " } } }), "global"],
        [wrap({ ...base, templates: ["t"] }, { templates: { t: { checkin: { type: "code", source: " " } } } }), "template:t"],
    ])
        assert.ok(L.validateAll(options).some((e) => e.scope === scope && e.field === "checkin.source"));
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
    const options = wrap({ ...base, checkin: L.checkinForMode(code, "disabled") }, { global: { checkin: original } });
    assert.equal(L.mergedFor(options, options.providers.main).checkin, false);
    L.setPath(options.providers.main, ["checkin"], L.checkinForMode(code, ""));
    assert.deepEqual(L.mergedFor(options, options.providers.main).checkin, original);
    assert.equal(Object.hasOwn(options.providers.main, "checkin"), false);
});
test("预设签到策略可分层继承，签到凭据按 API key 账号独立启用", async () => {
    const options = wrap({ ...base, key: { key: "api-key", cred: "account-cred" }, templates: ["checkin"] }, {
        global: { checkin: { type: "preset", preset: "xingchi" } },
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
    const sandbox = {
        URL, Function() { throw new Error("不能编译代码"); }, eval() { throw new Error("不能执行代码"); },
    };
    for (const file of ["presets.generated.js", "logic.js"]) {
        runInNewContext(readFileSync(new URL(`../page/${file}`, import.meta.url), "utf8"), sandbox, {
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
        const provider = { ...base, checkin };
        if (checkin.type === "preset")
            provider.key = { key: "k", cred: "preset-cred" };
        assert.equal(sandbox.AutocompactLogic.validateAll(wrap(provider)).length, 0, "浏览器只检查非空文本，不做 JS 语法分析");
    }
    assert.equal(sandbox.executed, undefined);
});
// 最小 DOM 驱动真实 app.js 的控件事件；不加载或执行用户签到代码。
async function loadPage(options) {
    class Element {
        tag;
        children = [];
        attrs = {};
        events = {};
        text = "";
        className = "";
        scrollTop = 0;
        dataset = {};
        classList = { toggle() { }, add() { }, remove() { } };
        constructor(tag) {
            this.tag = tag;
        }
        set innerHTML(value) { this.html = String(value); this.children = []; }
        get innerHTML() { return this.html ?? ""; }
        append(...nodes) { for (const node of nodes) {
            node.parentElement = this;
            this.children.push(node);
        } }
        replaceChildren(...nodes) { this.children = []; this.text = ""; this.append(...nodes); }
        setAttribute(name, value) { this.attrs[name] = String(value); }
        addEventListener(name, handler) { this.events[name] = handler; }
        set textContent(value) { this.text = String(value); this.children = []; }
        get textContent() { return this.text + this.children.map((node) => node.textContent).join(""); }
        fire(name, value) { if (value !== undefined)
            this.value = value; return this.events[name]?.({ target: this, currentTarget: this }); }
    }
    const roots = Object.fromEntries(["sidebar", "main", "status", "save", "revert", "migrate"].map((id) => [id, new Element("div")]));
    let saved;
    const sandbox = { URL, Node: Element, AutocompactLogic: L, setTimeout, clearTimeout,
        addEventListener() { }, window: { scrollTo() { } },
        document: { getElementById: (id) => roots[id], createElement: (tag) => new Element(tag), createTextNode: (text) => { const el = new Element("#text"); el.textContent = text; return el; } },
        magpie: { ready: Promise.resolve(), options: { get: async () => options, set: async (value) => { saved = L.clone(value); return value; } } },
    };
    await runInNewContext(readFileSync(new URL("../page/model-editor.js", import.meta.url), "utf8"), sandbox);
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
        for (const label of ["启用", "显示名称", "上游协议", "图标 URL / 路径", "Base URL", "API key / 账号池", "模型列表", "消息数上限", "诊断日志", "启用原生压缩", "单次尝试超时（ms）"]) {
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
    assert.deepEqual(select().children.slice(1).map((option) => option.textContent), ["OpenAI style", "Sub2API style", "NewAPI style", "AnyRouter", "不获取"]);
    select().fire("change", "newapi");
    await page.roots.save.fire("click");
    assert.equal(page.saved().providers.main.balance, "newapi");
    page.field("余额显示").children[0].children.find((el) => el.tag === "button").fire("click");
    assert.equal(selected(select()).value, "", "供应商重置后恢复模板继承");
    await page.roots.save.fire("click");
    assert.equal(Object.hasOwn(page.saved().providers.main, "balance"), false);
    page.nav("t").fire("click");
    assert.equal(selected(select()).value, "sub2api");
    select().fire("change", "newapi");
    await page.roots.save.fire("click");
    assert.equal(page.saved().templates.t.balance, "newapi");
    page.nav("main").fire("click");
    assert.equal(selected(select()).textContent, "继承（NewAPI style）");
    page.nav("t").fire("click");
    assert.equal(selected(select()).value, "newapi");
    page.field("余额显示").children[0].children.find((el) => el.tag === "button").fire("click");
    assert.equal(selected(select()).value, "");
    assert.equal(selected(select()).textContent, "继承（OpenAI style）", "模板界面继承全局值");
    await page.roots.save.fire("click");
    assert.equal(Object.hasOwn(page.saved().templates.t, "balance"), false);
    page.nav("全局设置").fire("click");
    assert.equal(selected(select()).value, "openai");
    select().fire("change", "newapi");
    await page.roots.save.fire("click");
    assert.equal(page.saved().global.balance, "newapi");
    page.nav("t").fire("click");
    assert.equal(selected(select()).textContent, "继承（NewAPI style）");
    page.nav("main").fire("click");
    assert.equal(selected(select()).textContent, "继承（NewAPI style）", "供应商继承模板和全局更新后的配置");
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
    assert.match(page.roots.status.textContent, /openai、sub2api、newapi、anyrouter、none 或布尔值/);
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
    assert.deepEqual(options.map((option) => option.value).sort(), Object.keys(presetLoaders).sort());
    assert.equal(options.find((option) => option.selected).value, "xingchi");
    for (const preset of globalThis.CheckinPresets) {
        page.byLabel("签到预设").fire("change", preset.id);
        assert.ok(page.field("签到预设").textContent.includes(preset.ui.hint), preset.id);
        if (preset.credential.mode === "token") {
            assert.equal(page.byLabel("账号 1 cred").attrs.placeholder, preset.credential.placeholder, preset.id);
            assert.ok(page.roots.main.textContent.includes(`cred 填写${preset.credential.label}。`), preset.id);
        }
        else {
            assert.ok(page.byLabel("账号 1 cred 用户名") && page.byLabel("账号 1 cred 登录口令"), preset.id);
        }
        if (preset.credential.hint)
            assert.ok(page.roots.main.textContent.includes(preset.credential.hint), preset.id);
    }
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
    assert.ok(!labels().includes("账号 2 cred") && !labels().includes("账号 2 balance_key"), "账号池不显示账号级凭据表单");
    assert.ok(!labels().includes("账号 1 cred 格式"), "令牌类预设没有格式选择");
    page.byLabel("签到预设").fire("change", "agentrouter-account");
    assert.ok(labels().includes("账号 1 cred 用户名") && labels().includes("账号 1 cred 登录口令"), "账号登录预设直接显示用户名与口令");
    page.byLabel("账号 1 cred 用户名").fire("input", "alice");
    page.byLabel("账号 1 cred 登录口令").fire("input", "pw");
    page.byLabel("余额显示").fire("change", "newapi");
    assert.ok(labels().includes("账号 1 balance_key 用户 ID"), "NewAPI style 显示令牌与用户 ID");
    page.byLabel("账号 1 balance_key").fire("input", "tok");
    page.byLabel("账号 1 balance_key 用户 ID").fire("input", "7");
    page.byLabel("余额显示").fire("change", "none");
    assert.ok(labels().includes("账号 1 balance_key"), "已有值仍可见以便清除");
    assert.ok(!labels().includes("账号 2 池密钥 1 balance_key"), "无值时不显示");
    await page.roots.save.fire("click");
    assert.deepEqual(page.saved().providers.main.key[0], { key: "k1", cred: JSON.stringify({ username: "alice", secret: "pw" }), balance_key: JSON.stringify({ key: "tok", user_id: "7" }) });
});
test("AnyRouter 余额和签到独立启用，共用池账号的登录凭据", async () => {
    const page = await loadPage(wrap({ baseURL: "https://anyrouter.top/", key: { keys: ["a", "b"] } }));
    page.byLabel("余额显示").fire("change", "anyrouter");
    assert.equal(page.byLabel("账号 1 balance_key"), undefined);
    assert.equal(page.byLabel("账号 1 池密钥 1 cred 用户名"), undefined);
    page.byLabel("账号 1 cred 用户名").fire("input", "alice");
    await page.roots.save.fire("click");
    assert.equal(page.saved(), undefined);
    assert.equal(page.byLabel("账号 1 cred 登录口令").attrs.type, "password");
    page.byLabel("账号 1 cred 登录口令").fire("input", "fixture");
    await page.roots.save.fire("click");
    const saved = page.saved().providers.main;
    assert.equal(saved.balance, "anyrouter");
    assert.equal(saved.checkin, undefined);
    assert.deepEqual(saved.key, { keys: ["a", "b"], cred: JSON.stringify({ username: "alice", secret: "fixture" }) });
    page.byLabel("签到方式").fire("change", "preset");
    page.byLabel("签到预设").fire("change", "anyrouter");
    page.byLabel("余额显示").fire("change", "none");
    await page.roots.save.fire("click");
    assert.equal(page.saved().providers.main.checkin.preset, "anyrouter");
    assert.equal(page.saved().providers.main.key.cred, saved.key.cred);
    assert.equal(await serverAccepts(page.saved()), true);
});
test("AnyRouter 继承配置校验首个地址、凭据和签到预设", async () => {
    const cred = JSON.stringify({ username: "user", secret: "fixture" });
    const provider = { baseURL: ["https://anyrouter.top/v1", base.baseURL], key: { key: "k", cred }, templates: ["t"] };
    for (const [change, valid] of [[{}, true], [{ baseURL: "https://anyrouter.top.example/v1" }, false],
        [{ baseURL: "http://anyrouter.top/v1" }, false], [{ key: [provider.key, "missing"] }, true],
        [{ key: { key: "k", cred: "not-json" } }, false], [{ checkin: { type: "preset", preset: "agentrouter-account" } }, false]]) {
        const options = wrap({ ...provider, ...change }, { templates: { t: { balance: "anyrouter" } } });
        assert.equal(L.validateAll(options).length === 0, valid);
        assert.equal(await serverAccepts(options), valid);
    }
});
test("签到 UI 使用每个 API key 绑定的 cred，不提供独立签到凭据字段", async () => {
    const page = await loadPage(wrap({ ...base, key: { key: "api-key", cred: "account-refresh" }, checkin: { type: "preset", preset: "xingchi" } }));
    assert.equal(page.byLabel("签到凭据（credential）"), undefined);
    assert.match(page.roots.main.textContent, /每个 API key 配置的 cred 字段读取/);
    assert.match(page.roots.main.textContent, /同一供应商有账号填写 cred 时注册签到/);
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
const clickButton = (page, text) => {
    const button = page.all().find((el) => el.tag === "button" && el.textContent === text);
    assert.ok(button, `找不到按钮：${text}`);
    return button.fire("click");
};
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
        if (typeof source === "object" && !Array.isArray(source))
            assert.equal(first.extra, "keep");
        if (Array.isArray(source))
            assert.deepEqual(result.key[1], source[1]);
    }
});
test("账号池只显示逐密钥凭据表单，保存不串改其他账号", async () => {
    const page = await loadPage(wrap({ ...base, checkin: { type: "code", source: "return {};" }, key: [{ key: "first", cred: "first-cred" }, { id: "pool", keys: ["second", { key: "third", cred: "third-cred", extra: true }] }] }));
    assert.equal(page.byLabel("账号 2 cred"), undefined, "账号池不显示签到凭据表单");
    assert.equal(page.byLabel("账号 2 balance_key"), undefined, "账号池不显示余额凭据表单");
    page.byLabel("账号 2 池密钥 1").fire("input", "new-second");
    page.byLabel("账号 2 池密钥 1 cred").fire("input", "second-cred");
    page.byLabel("账号 2 池密钥 2 balance_key").fire("input", "third-balance");
    await page.roots.save.fire("click");
    assert.deepEqual(page.saved().providers.main.key, [{ key: "first", cred: "first-cred" }, {
            id: "pool", keys: [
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
test("账号继承复制与重置连同余额字符串隔离全局、模板和供应商", async () => {
    const globalKey = { key: "global", cred: "global-cred", balance_key: JSON.stringify({ key: "global-balance", user_id: 42, extra: "keep" }) };
    const page = await loadPage(wrap({ baseURL: base.baseURL, templates: ["t"] }, { global: { key: globalKey }, templates: { t: {} } }));
    for (const name of ["t", "main"]) {
        page.nav(name).fire("click");
        assert.equal(page.field("余额查询密钥"), undefined);
        assert.equal(page.byLabel("账号 1 API key"), undefined);
        clickButton(page, "复制继承的账号配置");
        page.byLabel("账号 1 API key").fire("input", `${name}-key`);
        page.byLabel("账号 1 balance_key").fire("input", `${name}-balance`);
        await page.roots.save.fire("click");
        const layer = name === "t" ? page.saved().templates.t : page.saved().providers.main;
        assert.deepEqual(layer.key, { key: `${name}-key`, cred: "global-cred", balance_key: JSON.stringify({ key: `${name}-balance`, user_id: 42, extra: "keep" }) });
        assert.equal(Object.hasOwn(layer, "balance_key"), false);
        page.field("API key / 账号池").children[0].children.find((el) => el.tag === "button").fire("click");
        await page.roots.save.fire("click");
        assert.equal(Object.hasOwn(name === "t" ? page.saved().templates.t : page.saved().providers.main, "key"), false);
        assert.deepEqual(page.saved().global.key, globalKey);
    }
});
test("余额字符串未编辑逐字保存，编辑 JSON 令牌与 ID 保留元数据", async () => {
    for (const balance_key of [" legacy ", ' { "key": "token", "user_id": 42, "metadata": { "note": "keep" } } ']) {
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
        }
        else {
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
        wrap({ ...base }, { global: { balance_key: "old" } }),
        wrap({ ...base, templates: ["t"] }, { templates: { t: { balance_key: "old" } } }),
    ]) {
        const page = await loadPage(options);
        for (const name of ["全局设置", ...(options.templates ? ["t"] : []), "main"]) {
            page.nav(name).fire("click");
            assert.equal(page.field("余额查询密钥"), undefined);
            assert.equal(page.all().some((el) => el.tag === "button" && /复制继承的余额|添加余额查询密钥/.test(el.textContent)), false);
        }
        await page.roots.save.fire("click");
        assert.equal(page.saved(), undefined);
        assert.match(page.roots.status.textContent, /balance_key.*迁移.*账号对象/);
        page.nav("JSON 源码").fire("click");
        page.byLabel("JSON 源码").fire("input", JSON.stringify(wrap({ ...base, key: { key: "api", balance_key: "migrated" } })));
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
    clickButton(page, "添加 m options 字段");
    page.byLabel("m options.option 名称").fire("change", "nested");
    page.byLabel("m options.nested 类型").fire("change", "object");
    clickButton(page, "添加 m options.nested 字段");
    page.byLabel("m options.nested.option 类型").fire("change", "array");
    clickButton(page, "添加 m options.nested.option 列表项");
    page.byLabel("m options.nested.option.0 类型").fire("change", "null");
    page.byLabel("m 添加推理档位").fire("change", "high");
    clickButton(page, "添加 m variants.high 字段");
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
    ])
        assert.equal(L.validateAll(options).length === 0, await serverAccepts(options), JSON.stringify(options));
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
test("嵌套 balance_key 字符串覆盖不会合并其他令牌的用户 ID", () => {
    const options = wrap({ baseURL: base.baseURL, templates: ["t"], key: { key: "api", balance_key: JSON.stringify({ key: "own" }) } }, {
        global: { key: { key: "global-api", balance_key: JSON.stringify({ key: "global", user_id: 42 }) } },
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
test("页面使用的所有脚本都存在并被 HTML 引用", () => {
    const html = readFileSync(new URL("../page/index.html", import.meta.url), "utf8");
    for (const file of ["presets.generated.js", "logic.js", "app.js", "style.css"])
        assert.ok(html.includes(`"${file}"`));
    assert.ok(html.indexOf("presets.generated.js") < html.indexOf("logic.js"));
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
    for (const id of ["status", "save", "revert", "migrate"])
        assert.ok(html.includes(`id="${id}"`));
});
test("插件图标引用随包发布的 logo.svg", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/);
    assert.ok(pkg.files.includes("logo.svg"));
    const svg = readFileSync(new URL("../logo.svg", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    assert.equal(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8"), svg);
    assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
});
// ---------- 手动模型元数据与 pi catalog ----------
import { CATALOG_URL, LEVELS, enrichModels } from "../lib/model-metadata.js";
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
    const sandbox = {};
    new Function("globalThis", code)(sandbox);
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
    for (const [provider, models] of Object.entries(snap.data))
        for (const m of Object.values(models))
            assert.equal(m.provider, provider);
    for (const models of Object.values(snap.data))
        for (const m of Object.values(models))
            assert.ok(!("type" in m) && !("api" in m) && !("inputLimits" in m), "快照不应保留无关字段");
});
test("页面使用的 catalog 地址与服务端一致", () => {
    assert.equal(CATALOG_URL, L.CATALOG_URL);
    assert.deepEqual(LEVELS, L.LEVELS);
});
