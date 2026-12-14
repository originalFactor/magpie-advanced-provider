"use strict";
(async function init() {
    await magpie.ready;
    const L = globalThis.AutocompactLogic;
    const { ID_RE, isObj, clone, getPath, setPath, renameKey, asList, mergedFor, validateAll } = L;
    const $ = (id) => document.getElementById(id);
    const sidebar = $("sidebar"), main = $("main"), status = $("status"), saveButton = $("save"), revertButton = $("revert"), migrateButton = $("migrate");
    function h(tag, attrs, ...kids) {
        const el = document.createElement(tag);
        for (const [key, value] of Object.entries(attrs ?? {})) {
            if (value == null || value === false)
                continue;
            if (key === "class")
                el.className = value;
            else if (key.startsWith("on"))
                el.addEventListener(key.slice(2), value);
            else if (["value", "checked", "disabled", "selected"].includes(key))
                el[key] = value;
            else
                el.setAttribute(key, value === true ? "" : value);
        }
        const add = (kid) => {
            if (kid == null || kid === false)
                return;
            if (Array.isArray(kid))
                kid.forEach(add);
            else
                el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
        };
        kids.forEach(add);
        return el;
    }
    // 原生 replaceChildren 会把 null / false 当作文本 "null" 插入，这里先展平并过滤。
    function fill(el, ...kids) {
        el.replaceChildren(...kids.flat(Infinity).filter((kid) => kid != null && kid !== false));
    }
    const state = { options: {}, saved: "", sel: { kind: "global" }, errors: [], jsonText: "", open: new Map() };
    const stash = new WeakMap();
    let errorSlots = new Map();
    let renderVersion = 0;
    function showStatus(message, kind = "") {
        status.textContent = message;
        status.className = kind;
    }
    // ---------- 选中项与图层 ----------
    const scopeOf = (sel) => (sel.kind === "global" ? "global" : sel.kind === "template" ? `template:${sel.name}` : sel.kind === "provider" ? `provider:${sel.name}` : "root");
    function layerOf(sel) {
        const o = state.options;
        if (sel.kind === "global")
            return (o.global ??= {});
        if (sel.kind === "template")
            return o.templates?.[sel.name];
        if (sel.kind === "provider")
            return o.providers?.[sel.name];
        return undefined;
    }
    function ensureSelection() {
        if (state.sel.kind !== "json" && !layerOf(state.sel))
            state.sel = { kind: "global" };
    }
    // ---------- 变更与校验 ----------
    function touch() {
        state.errors = validateAll(state.options);
        for (const [key, slot] of errorSlots) {
            const found = state.errors.filter((e) => e.scope === scopeOf(state.sel) && (e.field === key || e.field.startsWith(`${key}.`)));
            slot.textContent = found.map((e) => e.message).join("；");
            slot.parentElement?.classList.toggle("invalid", found.length > 0);
        }
        renderSidebar();
        const dirty = dirtyNow();
        saveButton.disabled = !dirty;
        revertButton.disabled = !dirty;
        migrateButton.hidden = !L.hasLegacyCheckinCredentials(state.options);
        migrateButton.disabled = migrateButton.hidden;
        if (!dirty && status.className === "")
            showStatus("");
    }
    const dirtyNow = () => JSON.stringify(pruned(state.options)) !== state.saved;
    function pruned(options) {
        const copy = clone(options);
        if (isObj(copy.global) && !Object.keys(copy.global).length)
            delete copy.global;
        return copy;
    }
    const errorsFor = (scope) => state.errors.filter((e) => e.scope === scope);
    // ---------- 侧边栏 ----------
    function renderSidebar() {
        const o = state.options;
        const item = (sel, label, extra = {}) => {
            const active = state.sel.kind === sel.kind && state.sel.name === sel.name;
            const count = sel.kind === "json" ? 0 : errorsFor(scopeOf(sel)).length;
            return h("button", { type: "button", class: `nav-item${active ? " active" : ""}${extra.off ? " off" : ""}`, onclick: () => select(sel) }, extra.dot !== undefined ? h("span", { class: `dot${extra.dot ? " on" : ""}`, "aria-hidden": "true" }) : null, h("span", { class: "nav-label" }, label), extra.tag ? h("span", { class: "tag" }, extra.tag) : null, count ? h("span", { class: "badge", title: `${count} 个问题` }, count) : null);
        };
        const templates = Object.keys(isObj(o.templates) ? o.templates : {});
        const providers = Object.entries(isObj(o.providers) ? o.providers : {});
        fill(sidebar, item({ kind: "global" }, "全局设置"), h("div", { class: "nav-head" }, h("span", {}, "模板"), h("button", { type: "button", class: "mini", title: "新建模板", onclick: addTemplate }, "＋")), ...templates.map((name) => item({ kind: "template", name }, name)), templates.length ? null : h("p", { class: "nav-empty" }, "暂无模板"), h("div", { class: "nav-head" }, h("span", {}, `供应商 ${providers.length}/${L.MAX_PROVIDERS}`), h("button", { type: "button", class: "mini", title: "新建供应商", onclick: addProvider }, "＋")), ...providers.map(([id, cfg]) => item({ kind: "provider", name: id }, (isObj(cfg) && cfg.name) || id, { dot: isObj(cfg) && cfg.enabled !== false, off: isObj(cfg) && cfg.enabled === false, tag: isObj(cfg) ? cfg.protocol : undefined })), providers.length ? null : h("p", { class: "nav-empty" }, "暂无供应商，点击 ＋ 新建"), h("div", { class: "nav-head" }, h("span", {}, "高级")), item({ kind: "json" }, "JSON 源码"));
    }
    function select(sel) {
        if (state.sel.kind === "json" && sel.kind !== "json" && !applyJson())
            return;
        state.sel = sel;
        if (sel.kind === "json")
            state.jsonText = JSON.stringify(pruned(state.options), null, 2);
        renderMain();
        touch();
        main.scrollTop = 0;
        window.scrollTo(0, 0);
    }
    // ---------- 新建 / 删除 / 重命名 ----------
    function uniqueName(base, taken) {
        if (!Object.hasOwn(taken, base))
            return base;
        for (let i = 2;; i++)
            if (!Object.hasOwn(taken, `${base}-${i}`))
                return `${base}-${i}`;
    }
    function addTemplate() {
        state.options.templates = isObj(state.options.templates) ? state.options.templates : {};
        const name = uniqueName("template", state.options.templates);
        state.options.templates[name] = {};
        select({ kind: "template", name });
    }
    function addProvider() {
        state.options.providers = isObj(state.options.providers) ? state.options.providers : {};
        if (Object.keys(state.options.providers).length >= L.MAX_PROVIDERS)
            return showStatus(`最多支持 ${L.MAX_PROVIDERS} 个供应商`, "error");
        const id = uniqueName("provider", state.options.providers);
        state.options.providers[id] = { name: "新供应商", protocol: "responses" };
        select({ kind: "provider", name: id });
    }
    function duplicateProvider(id) {
        const providers = state.options.providers;
        const id2 = uniqueName(`${id}-copy`, providers);
        providers[id2] = clone(providers[id]);
        select({ kind: "provider", name: id2 });
    }
    function removeEntry(kind, name) {
        if (kind === "provider") {
            delete state.options.providers[name];
            for (const cfg of Object.values(state.options.providers))
                if (isObj(cfg?.summary) && cfg.summary.provider === name)
                    delete cfg.summary.provider;
        }
        else {
            delete state.options.templates[name];
            for (const cfg of Object.values(state.options.providers ?? {}))
                if (Array.isArray(cfg?.templates)) {
                    cfg.templates = cfg.templates.filter((t) => t !== name);
                    if (!cfg.templates.length)
                        delete cfg.templates;
                }
        }
        select({ kind: "global" });
    }
    function renameEntry(kind, from, to, input) {
        to = to.trim();
        const bucket = (kind === "provider" ? state.options.providers : state.options.templates);
        if (to === from)
            return;
        if (!to || (kind === "provider" && !ID_RE.test(to)) || Object.hasOwn(bucket, to)) {
            input.value = from;
            showStatus(!to ? "名称不能为空" : Object.hasOwn(bucket, to) ? `“${to}” 已存在` : "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头", "error");
            return;
        }
        renameKey(bucket, from, to);
        for (const cfg of Object.values(state.options.providers ?? {})) {
            if (kind === "template" && Array.isArray(cfg?.templates))
                cfg.templates = cfg.templates.map((t) => (t === from ? to : t));
            if (kind === "provider" && isObj(cfg?.summary) && cfg.summary.provider === from)
                cfg.summary.provider = to;
        }
        state.sel = { kind, name: to };
        showStatus("");
        renderMain();
        touch();
    }
    // 破坏性操作需要再点一次确认。
    function armed(label, action, className = "danger") {
        let timer;
        const button = h("button", { type: "button", class: className, onclick() {
                if (button.dataset.armed) {
                    clearTimeout(timer);
                    action();
                    return;
                }
                button.dataset.armed = "1";
                button.textContent = "再点一次确认";
                timer = setTimeout(() => { delete button.dataset.armed; button.textContent = label; }, 3000);
            } }, label);
        return button;
    }
    const numberOf = (input) => (input.value.trim() === "" ? undefined : Number(input.value));
    const textOf = (input) => (input.value === "" ? undefined : input.value);
    function field(ctx, def, control) {
        const key = def.path.join(".");
        const slot = h("span", { class: "error-text", role: "alert" });
        errorSlots.set(key, slot);
        const own = def.own ?? getPath(ctx.layer, def.path) !== undefined;
        const reset = own && !def.noReset
            ? h("button", { type: "button", class: "link", title: "清除此项，恢复继承或默认值", onclick() { ctx.set(def.path, undefined); renderMain(); touch(); } }, "重置")
            : null;
        return h("div", { class: `field${def.wide ? " wide" : ""}${def.disabled ? " disabled" : ""}` }, h("div", { class: "field-head" }, h("label", {}, def.label), reset), control, def.hint ? h("p", { class: "hint" }, def.hint) : null, slot);
    }
    function inheritedText(ctx, path) {
        const value = getPath(ctx.inherited, path);
        return value === undefined ? undefined : value;
    }
    const isInheritedScope = (ctx) => ctx.kind !== "global";
    const effectiveInherited = (ctx, def) => {
        const value = inheritedText(ctx, def.path);
        return value === undefined ? def.def : value;
    };
    const inheritLabel = (ctx, def, value = effectiveInherited(ctx, def)) => {
        const shown = value === undefined ? "未设置" : typeof value === "object" ? "已配置" : String(value);
        return isInheritedScope(ctx) ? `继承（${shown}）` : `默认（${shown}）`;
    };
    function control(ctx, def) {
        const value = getPath(ctx.layer, def.path);
        const inherit = effectiveInherited(ctx, def);
        const placeholder = def.placeholder ?? (inherit === undefined || typeof inherit === "object" ? inheritLabel(ctx, def) : (isInheritedScope(ctx) ? "继承：" : "默认：") + inherit);
        const commit = (v) => { ctx.set(def.path, v); touch(); };
        switch (def.type) {
            case "text":
                return h("input", { type: "text", value: value ?? "", placeholder, spellcheck: "false", oninput: (e) => commit(textOf(e.target)) });
            case "textarea":
                return h("textarea", { rows: def.rows ?? 4, placeholder, spellcheck: "false", value: value ?? "", oninput: (e) => commit(textOf(e.target)) });
            case "int":
            case "ratio":
                return h("input", { type: "number", value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1", oninput: (e) => commit(numberOf(e.target)) });
            case "bool": {
                const current = value === undefined ? "" : String(value);
                const inheritedBool = inherit === undefined ? def.def : inherit;
                const base = inheritLabel(ctx, def, inheritedBool).replace(String(inheritedBool), inheritedBool ? "开启" : "关闭");
                return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value === "true") }, h("option", { value: "", selected: current === "" }, base), h("option", { value: "true", selected: current === "true" }, "开启"), h("option", { value: "false", selected: current === "false" }, "关闭"));
            }
            case "select":
                return h("select", { onchange: (e) => { commit(e.target.value === "" ? undefined : e.target.value); if (def.rerender)
                        renderMain(); } }, h("option", { value: "", selected: value === undefined }, inheritLabel(ctx, def, inherit)), def.options.map((o) => h("option", { value: o, selected: value === o }, o)));
            case "balance": {
                const inheritedBalance = balanceChoice(inherit);
                const display = inheritedBalance ? BALANCE_SPECS[inheritedBalance].name : "无效配置";
                const current = value === undefined ? "" : balanceChoice(value) ?? "__invalid_balance__";
                const balanceLabel = isInheritedScope(ctx) ? `继承（${display}）` : `默认（${display}）`;
                return h("select", { "aria-label": def.label, onchange: (e) => {
                        if (e.target.value === "__invalid_balance__")
                            return;
                        commit(e.target.value === "" ? undefined : e.target.value);
                        renderMain();
                        touch();
                    } }, h("option", { value: "", selected: current === "" }, balanceLabel), Object.entries(BALANCE_SPECS).map(([value, spec]) => h("option", { value, selected: current === value }, spec.name)), current === "__invalid_balance__" ? h("option", { value: "__invalid_balance__", selected: true }, `无效配置（${String(value)}）`) : null);
            }
            case "providerRef": {
                const ids = Object.entries(state.options.providers ?? {}).filter(([id, c]) => id !== ctx.name && isObj(c) && c.enabled !== false).map(([id]) => id);
                const inherited = getPath(ctx.inherited, def.path);
                const stale = value !== undefined && !ids.includes(value);
                const ownLabel = isInheritedScope(ctx) ? `继承（${inherited ?? "当前供应商本身"}）` : "默认（当前供应商本身）";
                return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value) }, h("option", { value: "", selected: value === undefined }, ownLabel), stale ? h("option", { value, selected: true }, `${value}（不可用）`) : null, ids.map((id) => h("option", { value: id, selected: value === id }, id)));
            }
            default: throw new Error(`未知字段类型 ${def.type}`);
        }
    }
    const simple = (ctx, def) => field(ctx, def, control(ctx, def));
    // 字符串列表（baseURL / models 数组）。
    function listEditor(ctx, def, { write, read }) {
        const wrap = h("div", { class: "list" });
        const rows = () => read();
        const render = () => {
            const stored = rows(), items = stored.length ? stored : [""];
            fill(wrap, ...items.map((item, i) => {
                const input = h("input", { type: def.secret ? "password" : "text", value: item, autocomplete: "off", spellcheck: "false", placeholder: def.placeholder ?? "",
                    ...(def.secret ? { "aria-label": i === 0 ? (def.ariaLabel ?? def.label) : `${def.ariaLabel ?? def.label} ${i + 1}` } : {}),
                    oninput: (e) => { const next = rows(); next[i] = e.target.value; write(next); touch(); } });
                return h("div", { class: "row" }, input, def.secret ? h("button", { type: "button", class: "icon", title: "显示/隐藏", onclick() { input.type = input.type === "password" ? "text" : "password"; } }, "👁") : null, h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = rows(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"));
            }), h("button", { type: "button", class: "ghost", onclick() { const next = rows(); next.push(""); write(next); render(); touch(); } }, def.addLabel));
        };
        render();
        return wrap;
    }
    function urlOrKeyField(ctx, def) {
        const read = () => asList(getPath(ctx.layer, def.path)).map(String);
        const write = (items) => {
            const value = items.length === 0 || (items.length === 1 && items[0] === "") ? undefined : items.length === 1 ? items[0] : items;
            ctx.set(def.path, value);
        };
        return field(ctx, def, listEditor(ctx, def, { read, write }));
    }
    // 名称/值成对列表。read 返回 [[名称, 值], ...]，write 接收同样的结构。
    function kvList(read, write, addLabel) {
        const wrap = h("div", { class: "list" });
        const render = () => {
            fill(wrap, ...read().map(([name, value], i) => h("div", { class: "row" }, h("input", { type: "text", value: name, placeholder: "名称", spellcheck: "false", "aria-label": "名称", onchange(e) { const next = read(); next[i][0] = e.target.value; write(next); touch(); } }), h("input", { type: "text", value: value, placeholder: "值", spellcheck: "false", "aria-label": "值", oninput(e) { const next = read(); next[i][1] = e.target.value; write(next); touch(); } }), h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = read(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"))), h("button", { type: "button", class: "ghost", onclick() {
                    const next = read();
                    let name = "x-header", k = 2;
                    while (next.some(([n]) => n === name))
                        name = `x-header-${k++}`;
                    next.push([name, ""]);
                    write(next);
                    render();
                    touch();
                } }, addLabel));
        };
        render();
        return wrap;
    }
    function secretInput(label, value, write, { caption = label, placeholder } = {}) {
        const input = h("input", { type: "password", value: value ?? "", placeholder, autocomplete: "off", spellcheck: "false", "aria-label": label,
            oninput: (e) => { write(e.target.value); touch(); } });
        return h("label", { class: "inline grow" }, caption, h("div", { class: "row" }, input, h("button", { type: "button", class: "icon", title: `显示/隐藏${label}`, "aria-label": `显示/隐藏${label}`, onclick() { input.type = input.type === "text" ? "password" : "text"; } }, "👁")));
    }
    // ---------- 账号凭据：随签到预设与余额方式切换填写方式 ----------
    const presetTitle = (preset) => `${preset.name}（${preset.description}）`;
    const BALANCE_SPECS = {
        openai: { name: "OpenAI style", tag: "可选", summary: "balance_key 可选，留空使用账号 API key 查询。", hint: "留空时使用该账号的 API key 查询余额；仅在余额接口需要专用令牌时填写。" },
        sub2api: { name: "Sub2API style", tag: "可选", summary: "balance_key 可选，留空使用账号 API key 查询。", hint: "留空时使用该账号的 API key（Bearer）查询 usage；仅在需要专用令牌时填写。" },
        newapi: { name: "NewAPI style", tag: "必填", summary: "balance_key 必填系统访问令牌，用户 ID 可选。", hint: "填写系统访问令牌，不要使用模型 key。站点提示 New-Api-User 错误时再填写用户 ID，保存为 JSON 字符串。" },
        anyrouter: { name: "AnyRouter", tag: "未使用", summary: "用 cred 查询账号余额。站点要求验证时，仅显示首个 API key 的有限额度。", hint: "AnyRouter 不使用 balance_key。" },
        none: { name: "不获取", tag: "未使用", summary: "不查询余额，无需填写 balance_key。", hint: "余额查询已关闭，该值暂不使用。" },
    };
    const mergedCheckin = (ctx) => L.mergeConfig({ checkin: clone(ctx.inherited.checkin) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
    function balanceChoice(value) {
        if (typeof value === "boolean")
            return value ? "openai" : "none";
        if (typeof value === "string" && Object.hasOwn(BALANCE_SPECS, value))
            return value;
    }
    function credSpec(checkin) {
        if (!isObj(checkin))
            return { mode: "none", title: "未启用" };
        const preset = checkin.type === "preset" ? L.PRESETS.get(checkin.preset) : undefined;
        if (preset)
            return { ...preset.credential, title: presetTitle(preset) };
        return { mode: "free", title: checkin.type === "preset" ? "签到预设" : "自定义签到", hint: "脚本通过 ctx.credential 读取；留空则传入空字符串。" };
    }
    const credSummary = (spec) => spec.mode === "none" ? "未启用，无需填写 cred。"
        : `${spec.title}，${spec.mode === "login" ? "cred 填写登录账号和口令。" : spec.mode === "token" ? `cred 填写${spec.label}。` : "cred 按脚本需要填写令牌 / Cookie 或账号登录。"}`;
    function bindingHead(title, tag, required = false) {
        return h("div", { class: "binding-head" }, h("span", { class: "inline-title" }, title), h("span", { class: `tag${required ? " req" : ""}` }, tag));
    }
    // cred 与 balance_key 一样存储字符串；token 模式直接写原文，login 模式写 {"username","secret"} JSON，free 模式可在两者间切换。
    function credentialBinding(get, set, label, spec) {
        if (spec.mode === "none" && get() === undefined)
            return null;
        const box = h("div", { class: "binding" });
        const loginOf = () => {
            try {
                const parsed = JSON.parse(get() ?? "");
                if (isObj(parsed) && (Object.hasOwn(parsed, "username") || Object.hasOwn(parsed, "secret")))
                    return parsed;
            }
            catch { }
            return undefined;
        };
        const setLogin = (patch) => set(JSON.stringify({ username: "", secret: "", ...loginOf(), ...patch }));
        const render = () => {
            const value = get(), login = loginOf();
            const mode = spec.mode === "free" ? (login ? "login" : "token") : spec.mode === "login" ? "login" : "token";
            const picker = spec.mode === "free" ? h("select", { "aria-label": `${label} 格式`, onchange(e) {
                    if (e.target.value === "login")
                        setLogin({});
                    else
                        set("");
                    render();
                    touch();
                } }, h("option", { value: "token", selected: !login }, "令牌 / Cookie"), h("option", { value: "login", selected: !!login }, "账号登录")) : null;
            const body = mode === "login"
                ? h("div", { class: "model-grid", role: "group", "aria-label": spec.mode === "login" ? spec.label : label }, h("label", { class: "inline" }, `${label} 用户名`, h("input", { type: "text", value: login?.username ?? "", "aria-label": `${label} 用户名`, autocomplete: "off", spellcheck: "false",
                    oninput(e) { setLogin({ username: e.target.value }); touch(); } })), secretInput(`${label} 登录口令`, login?.secret, (next) => setLogin({ secret: next })))
                : secretInput(label, value, set, spec.mode === "token" ? { caption: `${label}（${spec.label}）`, placeholder: spec.placeholder } : undefined);
            const warn = spec.mode === "none" ? "签到未启用，该 cred 暂不使用。"
                : spec.mode === "login" && value !== undefined && value !== "" && !login ? "当前 cred 不是账号登录 JSON；填写用户名或口令后将覆盖原值。"
                    : spec.mode === "token" && login ? "当前 cred 是账号登录 JSON，与所选预设不匹配；编辑后将替换为令牌。" : null;
            const hint = spec.hint ?? (spec.mode === "token" ? "每个账号单独签到，凭据失效后需手动更新。" : null);
            fill(box, bindingHead(spec.mode === "login" ? "登录凭据 cred" : "签到凭据 cred", spec.title), picker, body, warn ? h("p", { class: "hint warn" }, warn) : null, hint ? h("p", { class: "hint" }, hint) : null, h("button", { type: "button", class: "link", onclick() { set(undefined); render(); touch(); } }, `清除 ${label}（使用默认凭据）`));
        };
        render();
        return box;
    }
    // balance_key 与 cred 一样存储字符串；只有编辑时才重写 JSON，保留原文和附加元数据。
    // NewAPI style 直接显示令牌与用户 ID；其他方式显示单个令牌，已有 JSON 字符串时仍显示用户 ID 以便保留。
    function balanceBinding(read, write, label, style, note) {
        const unused = style === "none" || style === "anyrouter";
        if (unused && read() === undefined)
            return null;
        const spec = BALANCE_SPECS[style];
        const box = h("div", { class: "binding" });
        const parsed = () => {
            const value = read();
            if (typeof value !== "string" || !value.trimStart().startsWith("{"))
                return undefined;
            try {
                const entry = JSON.parse(value);
                return isObj(entry) ? entry : undefined;
            }
            catch {
                return undefined;
            }
        };
        const writeKey = (next) => {
            const entry = parsed();
            write(entry ? JSON.stringify({ ...entry, key: next }) : next);
        };
        const writeUserId = (next) => {
            const entry = parsed();
            if (!entry && next === "")
                return;
            const object = { ...(entry ?? { key: typeof read() === "string" ? read() : "" }) };
            if (next === "")
                delete object.user_id;
            else
                object.user_id = next;
            write(JSON.stringify(object));
        };
        const render = () => {
            const entry = parsed(), value = read();
            const body = style === "newapi" || entry
                ? h("div", { class: "model-grid" }, secretInput(label, entry ? (typeof entry.key === "string" ? entry.key : JSON.stringify(entry.key)) : typeof value === "string" || value === undefined ? value : JSON.stringify(value), writeKey, { caption: `${label}（系统访问令牌）`, placeholder: "系统访问令牌" }), h("label", { class: "inline" }, `${label} 用户 ID`, h("input", { type: "text", inputmode: "numeric", pattern: "[0-9]*", value: entry?.user_id ?? "", placeholder: "可选，正整数", "aria-label": `${label} 用户 ID`, autocomplete: "off", spellcheck: "false",
                    oninput(e) { writeUserId(e.target.value); touch(); } })))
                : secretInput(label, typeof value === "string" || value === undefined ? value : JSON.stringify(value), write, { placeholder: "留空使用 API key" });
            const warn = unused ? spec.hint : entry && style !== "newapi" ? "JSON 字符串中的 user_id 仅 NewAPI style 使用。" : null;
            fill(box, bindingHead("余额令牌 balance_key", `${spec.name} · ${spec.tag}`, style === "newapi"), body, warn ? h("p", { class: "hint warn" }, warn) : h("p", { class: "hint" }, spec.hint), note ? h("p", { class: "hint" }, note) : null, h("button", { type: "button", class: "link", onclick() { write(undefined); render(); touch(); } }, `清除 ${label}（使用默认余额凭据）`));
        };
        render();
        return box;
    }
    // 任意嵌套选项按实际类型编辑；对象键与数组位置不解析为路径，保留自定义字段。
    function valueEditor(read, write, label) {
        const wrap = h("div", { class: "value-editor stack" });
        const kindOf = (value) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
        const defaults = { string: "", number: 0, boolean: false, null: null, object: {}, array: [] };
        const types = { string: "文本", number: "数值", boolean: "布尔", null: "空值", object: "对象", array: "列表" };
        const render = () => {
            const value = read(), kind = kindOf(value);
            if (kind === "object" || kind === "array") {
                const entries = kind === "array" ? value.map((item, index) => [String(index), item]) : Object.entries(value);
                const put = (key, next) => {
                    const current = read();
                    write(kind === "array" ? current.map((item, index) => String(index) === key ? next : item)
                        : Object.fromEntries(Object.entries(current).map(([name, item]) => [name, name === key ? next : item])));
                };
                fill(wrap, ...entries.map(([key, item]) => {
                    const childLabel = `${label}.${key}`;
                    const name = kind === "array" ? h("span", { class: "inline-title grow" }, `第 ${Number(key) + 1} 项`)
                        : h("input", { type: "text", value: key, "aria-label": `${childLabel} 名称`, spellcheck: "false", onchange(e) {
                                const next = e.target.value;
                                if (!next.trim() || (next !== key && Object.hasOwn(read(), next))) {
                                    e.target.value = key;
                                    showStatus("名称不能为空或重复", "error");
                                    return;
                                }
                                write(Object.fromEntries(Object.entries(read()).map(([name, entry]) => [name === key ? next : name, entry])));
                                render();
                                touch();
                            } });
                    const type = h("select", { "aria-label": `${childLabel} 类型`, onchange(e) { put(key, clone(defaults[e.target.value])); render(); touch(); } }, Object.entries(types).map(([id, text]) => h("option", { value: id, selected: kindOf(item) === id }, text)));
                    return h("div", { class: "value-entry stack" }, h("div", { class: "row" }, name, type, h("button", { type: "button", class: "icon", "aria-label": `移除 ${childLabel}`, onclick() {
                            write(kind === "array" ? read().filter((_, index) => String(index) !== key) : Object.fromEntries(Object.entries(read()).filter(([name]) => name !== key)));
                            render();
                            touch();
                        } }, "✕")), valueEditor(() => read()[key], (next) => put(key, next), childLabel));
                }), h("button", { type: "button", class: "ghost", onclick() {
                        if (kind === "array")
                            write([...read(), ""]);
                        else
                            write({ ...read(), [uniqueName("option", read())]: "" });
                        render();
                        touch();
                    } }, kind === "array" ? `添加 ${label} 列表项` : `添加 ${label} 字段`));
            }
            else if (kind === "boolean") {
                fill(wrap, h("select", { "aria-label": label, onchange(e) { write(e.target.value === "true"); touch(); } }, h("option", { value: "true", selected: value === true }, "是"), h("option", { value: "false", selected: value === false }, "否")));
            }
            else if (kind === "null")
                fill(wrap, h("span", { class: "hint" }, "null"));
            else
                fill(wrap, h(kind === "string" ? "textarea" : "input", { type: kind === "number" ? "number" : undefined, step: "any", rows: 2,
                    value, "aria-label": label, spellcheck: "false", oninput(e) {
                        if (kind === "number" && (!e.target.value.trim() || !Number.isFinite(Number(e.target.value))))
                            return;
                        write(kind === "number" ? Number(e.target.value) : e.target.value);
                        touch();
                    } }));
        };
        render();
        return wrap;
    }
    function keyConfigField(ctx, def) {
        const bindingValue = (entry, key) => typeof entry === "string" ? undefined : entry?.[key];
        const read = () => ctx.layer.key ?? ctx.layer.apiKey;
        const inherited = ctx.inherited.key ?? ctx.inherited.apiKey;
        const write = (value) => { ctx.set(["key"], value); ctx.set(["apiKey"], undefined); };
        const entries = () => asList(read());
        const wrap = h("div", { class: "stack" });
        const update = (index, value) => {
            const next = entries().slice();
            next[index] = value;
            write(Array.isArray(read()) || next.length !== 1 ? next : next[0]);
        };
        const style = balanceChoice(ctx.layer.balance ?? ctx.inherited.balance) ?? "openai";
        const checkin = mergedCheckin(ctx);
        const anyRouter = style === "anyrouter" || (checkin?.type === "preset" && checkin.preset === "anyrouter");
        const spec = style === "anyrouter" ? { ...L.PRESETS.get("anyrouter").credential, title: BALANCE_SPECS.anyrouter.name } : credSpec(checkin);
        const summary = h("div", { class: "binding-summary" }, h("p", { class: "hint" }, h("strong", {}, anyRouter ? "账号：" : "签到："), credSummary(spec)), h("p", { class: "hint" }, h("strong", {}, "余额："), `${BALANCE_SPECS[style].name}，${BALANCE_SPECS[style].summary}`));
        const render = () => {
            fill(wrap, summary, read() === undefined ? h("p", { class: "hint" }, inherited === undefined ? "尚未配置 API key。" : "正在继承 API key；添加或编辑前可复制继承配置。") : null, ...entries().map((entry, index) => {
                const get = () => entries()[index];
                const pool = isObj(entry) && Object.hasOwn(entry, "keys");
                const set = (key, value) => {
                    const current = get();
                    const next = isObj(current) ? { ...current } : { key: current };
                    if (value === undefined)
                        delete next[key];
                    else
                        next[key] = value;
                    update(index, next);
                };
                const label = `账号 ${index + 1}`;
                const metadata = (key, text) => h("label", { class: "inline" }, text, h("input", { type: "text", value: typeof entry === "string" ? "" : entry?.[key] ?? "", "aria-label": `${label} ${key}`, spellcheck: "false", oninput(e) { set(key, textOf(e.target)); touch(); } }));
                const keys = h("div", { class: "stack" });
                const poolKeys = () => get().keys;
                const renderKeys = () => fill(keys, ...(poolKeys() ?? []).map((binding, keyIndex) => {
                    const keyLabel = `${label} 池密钥 ${keyIndex + 1}`;
                    const current = () => poolKeys()[keyIndex];
                    const put = (key, value) => {
                        const item = current();
                        const next = isObj(item) ? { ...item } : { key: item };
                        if (value === undefined)
                            delete next[key];
                        else
                            next[key] = value;
                        set("keys", poolKeys().map((item, i) => i === keyIndex ? next : item));
                    };
                    return h("div", { class: "key-pool" }, secretInput(keyLabel, isObj(binding) ? binding.key : binding, (value) => {
                        if (isObj(current()))
                            put("key", value);
                        else
                            set("keys", poolKeys().map((item, i) => i === keyIndex ? value : item));
                    }), !anyRouter && credentialBinding(() => bindingValue(current(), "cred"), (value) => put("cred", value), `${keyLabel} cred`, spec), balanceBinding(() => bindingValue(current(), "balance_key"), (value) => put("balance_key", value), `${keyLabel} balance_key`, style), h("button", { type: "button", class: "link", onclick() { set("keys", poolKeys().filter((_, i) => i !== keyIndex)); renderKeys(); touch(); } }, `移除 ${keyLabel}`));
                }), h("button", { type: "button", class: "ghost", onclick() { set("keys", [...poolKeys(), ""]); renderKeys(); touch(); } }, `添加 ${label} 池密钥`));
                if (pool)
                    renderKeys();
                return h("div", { class: "model account" }, h("div", { class: "row" }, h("strong", { class: "grow" }, pool ? `${label} · 密钥池` : label), h("button", { type: "button", class: "icon", "aria-label": `移除 ${label}`, onclick() { const next = entries().filter((_, i) => i !== index); write(next.length ? next : undefined); render(); touch(); } }, "✕")), h("div", { class: "model-grid" }, metadata("id", "账号 ID（可选）"), metadata("name", "显示名称（可选）")), pool ? keys : secretInput(`${label} API key`, isObj(entry) ? entry.key : entry, (value) => { if (isObj(get()))
                    set("key", value);
                else
                    update(index, value); }), pool && !anyRouter ? null : credentialBinding(() => bindingValue(get(), "cred"), (value) => set("cred", value), `${label} cred`, spec), pool ? null : balanceBinding(() => bindingValue(get(), "balance_key"), (value) => set("balance_key", value), `${label} balance_key`, style));
            }), h("div", { class: "model-toolbar" }, inherited !== undefined && read() === undefined ? h("button", { type: "button", class: "secondary small", onclick() { write(clone(inherited)); render(); touch(); } }, "复制继承的账号配置") : null, h("button", { type: "button", class: "ghost", onclick() { write([...entries(), ""]); render(); touch(); } }, "添加 API key 账号"), h("button", { type: "button", class: "ghost", onclick() { write([...entries(), { keys: [""] }]); render(); touch(); } }, "添加账号池")));
        };
        render();
        return field({ ...ctx, set: (_, value) => write(value) }, { ...def, own: read() !== undefined }, wrap);
    }
    function headersField(ctx, def) {
        const read = () => (isObj(getPath(ctx.layer, def.path)) ? Object.entries(getPath(ctx.layer, def.path)) : []);
        const write = (entries) => ctx.set(def.path, entries.length ? Object.fromEntries(entries) : undefined);
        return field(ctx, def, kvList(read, write, "添加请求头"));
    }
    function promptField(ctx, def) {
        const value = getPath(ctx.layer, def.path);
        const mode = value === undefined ? "" : value === false ? "off" : value === true ? "builtin" : "custom";
        const inheritedValue = getPath(ctx.inherited, def.path);
        const inherited = inheritedValue === undefined ? false : inheritedValue;
        const effective = value === undefined ? inherited : value;
        const inheritedMode = effective === false ? "关闭" : effective === true ? "内置提示词" : "自定义提示词";
        const area = h("textarea", { rows: 4, spellcheck: "false", value: typeof effective === "string" ? effective : "", placeholder: "自定义提示词；{n} 会替换为 maxMessages",
            oninput: (e) => { ctx.set(def.path, e.target.value === "" ? "" : e.target.value); touch(); } });
        area.hidden = effective !== "custom" && typeof effective !== "string";
        const select = h("select", { onchange(e) {
                const v = e.target.value;
                ctx.set(def.path, v === "" ? undefined : v === "off" ? false : v === "builtin" ? true : (area.value || "当前自动压缩窗口为 {n} 条消息，工具调用和结果也计数。超过窗口后历史会自动压缩，请减少工具调用轮次，尽量批量调用工具。"));
                if (v === "custom" && !area.value)
                    area.value = getPath(ctx.layer, def.path);
                area.hidden = v !== "custom";
                touch();
            } }, h("option", { value: "", selected: mode === "" }, isInheritedScope(ctx) ? `继承（${inheritedMode}）` : "默认（关闭）"), h("option", { value: "off", selected: mode === "off" }, "关闭"), h("option", { value: "builtin", selected: mode === "builtin" }, "使用内置提示词"), h("option", { value: "custom", selected: mode === "custom" }, "自定义"));
        return field(ctx, def, h("div", { class: "stack" }, select, area));
    }
    function checkinField(ctx, def) {
        if (state.sel.kind === "template")
            ctx = { ...ctx, inherited: state.options.global ?? {} };
        const set = ctx.set;
        ctx = { ...ctx, set(path, value) {
                if (path.length === 1 && path[0] === "checkin" && value === undefined) {
                    const bucket = { ...stash.get(ctx.layer) };
                    delete bucket.checkin;
                    delete bucket.checkinCustomType;
                    stash.set(ctx.layer, bucket);
                }
                set(path, value);
            } };
        const own = ctx.layer.checkin, inherited = ctx.inherited.checkin;
        const effective = L.mergeConfig({ checkin: clone(inherited) }, own === undefined ? {} : { checkin: own }).checkin;
        const customType = (value) => ["code", "upload"].includes(value?.type);
        const customOrLegacy = (value) => customType(value) || value?.type === "module";
        const mode = own === undefined ? "" : own === false ? "disabled" : customOrLegacy(effective) ? "custom" : isObj(effective) ? effective.type : "invalid";
        const label = (value) => value === undefined || value === false ? "关闭" : value?.type === "preset" ? "预设" : customOrLegacy(value) ? "自定义" : "无效配置";
        const switchMode = (next) => {
            const bucket = { ...stash.get(ctx.layer) };
            if (next === "custom" && bucket.checkinCustomType === "module")
                bucket.checkinCustomType = "code";
            const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
            if (isObj(current))
                bucket.checkin = clone(current);
            if (customOrLegacy(current))
                bucket.checkinCustomType = current.type;
            stash.set(ctx.layer, bucket);
            const previous = isObj(current) ? current : bucket.checkin ?? inherited;
            ctx.set(["checkin"], L.checkinForMode(previous, next === "custom" ? (bucket.checkinCustomType === "module" ? "code" : bucket.checkinCustomType ?? "custom") : next));
            renderMain();
            touch();
        };
        const picker = h("select", { "aria-label": "签到方式", onchange: (e) => switchMode(e.target.value) }, h("option", { value: "", selected: mode === "" }, isInheritedScope(ctx) ? `继承（${label(inherited)}）` : `默认（${label(inherited)}）`), h("option", { value: "disabled", selected: mode === "disabled" }, "关闭"), h("option", { value: "preset", selected: mode === "preset" }, "预设"), h("option", { value: "custom", selected: mode === "custom" }, "自定义"), !["", "disabled", "preset", "custom"].includes(mode) ? h("option", { value: mode ?? "invalid", selected: true }, "无效配置，请选择方式") : null);
        const active = isObj(effective), preset = effective?.type === "preset", custom = customOrLegacy(effective), code = effective?.type === "code";
        const selectedPreset = preset ? L.PRESETS.get(effective.preset) : undefined;
        const legacy = effective?.type === "module";
        const sourceDef = { path: ["checkin", "source"], label: code ? "异步函数体（source）" : "模块代码（source）", wide: true,
            hint: code ? "只填写 async function(ctx) 的函数体，可用 await / return；不要填写 export、完整函数或函数表达式。上传文件会切换为模块代码。"
                : "填写或上传 UTF-8 JS / MJS 模块，需 export default async function(ctx)。内容随配置保存，不依赖本地路径；不支持相对路径导入。" };
        let uploadRequest = 0;
        const source = custom && !legacy ? javascriptEditor(effective.source ?? "", sourceDef.label, code ? "const response = await ctx.fetch(\"checkin\", { method: \"POST\", headers: ctx.headers });\nreturn { outcome: response.ok ? \"done\" : \"failed\" };" : "export default async function(ctx) {\n  return { outcome: \"done\" };\n}", (value) => { uploadRequest++; ctx.set(["checkin", "source"], value); touch(); }) : null;
        const version = renderVersion;
        const fileInput = custom ? h("input", { type: "file", accept: ".js,.mjs,text/javascript,application/javascript", "aria-label": "上传签到文件",
            async onchange(e) {
                const file = e.target.files?.[0];
                const request = ++uploadRequest;
                if (!file)
                    return;
                try {
                    if (!/\.(?:m?js)$/i.test(file.name))
                        throw new Error("请选择 .js 或 .mjs 文件");
                    const text = (await file.text()).replace(/^﻿/, "");
                    if (version !== renderVersion || request !== uploadRequest)
                        return;
                    if (!text.trim())
                        throw new Error("文件内容为空，请选择包含签到模块代码的文件");
                    const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
                    ctx.set(["checkin"], { ...L.checkinForMode(current, "upload"), source: text });
                    renderMain();
                    touch();
                    showStatus("已载入文件，请检查代码后保存配置。");
                }
                catch (error) {
                    if (version === renderVersion && request === uploadRequest) {
                        const { message } = error;
                        showStatus(message === "请选择 .js 或 .mjs 文件" || message?.startsWith("文件内容为空") ? message : "读取文件失败，请重新选择文件。", "error");
                    }
                }
                finally {
                    e.target.value = "";
                }
            } }) : null;
        return h("div", { class: "field wide stack" }, field(ctx, def, picker), preset ? field(ctx, { path: ["checkin", "preset"], label: "签到预设", wide: true, hint: selectedPreset?.ui.hint }, h("select", { "aria-label": "签到预设", onchange(e) { ctx.set(["checkin", "preset"], e.target.value); renderMain(); touch(); } }, Array.from(L.PRESETS.values(), (entry) => h("option", { value: entry.id, selected: entry === selectedPreset }, presetTitle(entry))), !selectedPreset ? h("option", { value: effective.preset ?? "", selected: true }, "请选择有效预设") : null)) : null, custom ? field(ctx, { path: ["checkin", "type"], label: "自定义方式", wide: true, hint: "函数体与模块共用 source，切换后请按对应格式检查代码。" }, h("select", { "aria-label": "自定义方式", onchange: (e) => switchMode(e.target.value) }, h("option", { value: "code", selected: code }, "异步函数体"), h("option", { value: "upload", selected: effective.type === "upload" }, "模块代码（支持上传）"), legacy ? h("option", { value: "legacy", selected: true, disabled: true }, "旧配置（请上传文件替换）") : null)) : null, custom ? h("div", { class: "stack" }, h("label", { class: "inline" }, "上传签到文件", fileInput), h("p", { class: "hint" }, "选择 .js / .mjs 文件会替换 source 并切换为模块代码；仅在浏览器读取，保存配置后由宿主执行。"), legacy ? h("p", { class: "hint warn" }, "当前配置仍引用旧本地模块，未修改时继续兼容。页面不再编辑文件路径，请上传文件替换，或切换到代码方式。") : null) : null, custom ? h("p", { class: "hint warn" }, "仅运行你信任的代码：签到在 Magpie 宿主执行，不是沙箱，可访问凭据及宿主资源。配置页只做语法高亮，不导入或执行代码。") : null, active ? h("p", { class: "hint" }, "签到凭据从每个 API key 配置的 cred 字段读取；同一供应商有账号填写 cred 时注册签到，未填写的账号不发起请求。预设需要填写对应账号的网页 refresh token、Cookie 或登录凭据。") : null, active && !preset ? field(ctx, { path: ["checkin", "refreshToken"], label: "刷新令牌（refreshToken）", wide: true,
            hint: "可选；脚本通过 ctx.refreshToken 读取（未配置时为空字符串），自定义签到不会自动刷新令牌。清空输入会显式覆盖继承，重置恢复继承。" }, h("input", { type: "password", "aria-label": "刷新令牌（refreshToken）", autocomplete: "off", spellcheck: "false", value: effective.refreshToken ?? "",
            placeholder: "可选网页刷新令牌", oninput(e) { ctx.set(["checkin", "refreshToken"], e.target.value); touch(); } })) : null, custom && !legacy ? field(ctx, sourceDef, source) : null, active ? simple(ctx, { type: "int", path: ["checkin", "timeoutMs"], label: "签到超时（ms）", min: 100, def: 15000, hint: "至少 100 的整数，默认 15000；0 不允许。留空继承或使用默认值。" }) : null, custom ? h("details", {}, h("summary", {}, "ctx 与返回结果约定"), h("div", { class: "stack" }, h("p", { class: "hint" }, "ctx 包含 id、baseURL、baseURLs、protocol、key、keys、credential、refreshToken、headers（Headers）、provider（宿主描述）、signal 和 fetch。ctx.credential 是当前 API key 对象的 cred，ctx.refreshToken 来自可选 checkin.refreshToken；未配置时为空字符串，不会自动用作请求认证，自定义签到不会自动刷新。"), h("p", { class: "hint" }, "ctx.fetch 将相对路径解析到首个 API 根地址，沿用超时、http1Only 和 TLS 设置，redirect 为 error。它不会自动添加认证；如需认证，请显式传入 headers: ctx.headers。"), h("p", { class: "hint" }, "返回 { outcome: \"done\" } 等结果。Magpie outcome：claimed、done、ineligible、inactive、captcha、failed。错误默认返回安全提示，不回显凭据。"))) : null);
    }
    function templatesField(ctx, def) {
        const wrap = h("div", { class: "list" });
        const names = () => Object.keys(isObj(state.options.templates) ? state.options.templates : {});
        const read = () => asList(ctx.layer.templates).map(String);
        const write = (items) => ctx.set(["templates"], items.length ? items : undefined);
        const render = () => {
            const chosen = read(), free = names().filter((n) => !chosen.includes(n));
            fill(wrap, ...chosen.map((name, i) => h("div", { class: "row chip" }, h("span", { class: "grow" }, `${i + 1}. ${name}`), h("button", { type: "button", class: "icon", title: "上移", disabled: i === 0, onclick() { const n = read(); [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); renderMain(); touch(); } }, "↑"), h("button", { type: "button", class: "icon", title: "下移", disabled: i === chosen.length - 1, onclick() { const n = read(); [n[i + 1], n[i]] = [n[i], n[i + 1]]; write(n); renderMain(); touch(); } }, "↓"), h("button", { type: "button", class: "icon", title: "移除", onclick() { const n = read(); n.splice(i, 1); write(n); renderMain(); touch(); } }, "✕"))), free.length ? h("select", { onchange(e) { if (!e.target.value)
                    return; write([...read(), e.target.value]); renderMain(); touch(); } }, h("option", { value: "" }, chosen.length ? "追加模板…" : "选择模板…"), free.map((n) => h("option", { value: n }, n))) : null, !chosen.length && !free.length ? h("p", { class: "hint" }, "暂无模板，可在侧边栏新建。") : null);
        };
        render();
        return field(ctx, def, wrap);
    }
    const { modelsField } = globalThis.AutocompactModelEditor({ L, state, stash, clone, h, fill, touch, uniqueName, listEditor, field, valueEditor, kvList, mergedFor, isObj, asList, getPath, setPath, textOf, numberOf, renameKey, showStatus });
    // ---------- 表单布局 ----------
    const B = (path, label, hint, extra = {}) => ({ type: "bool", path, label, hint, ...extra });
    function sections(kind, protocol) {
        const provider = kind === "provider";
        const responsesOnly = () => protocol !== undefined && protocol !== "responses";
        // 顺序按依赖排列：余额与签到先于账号，账号卡片里的 cred / balance_key 随二者自动切换。
        return [
            { title: "基本", desc: "名称、协议与模板引用。", fields: [
                    { type: "bool", path: ["enabled"], label: "启用", def: true, hint: "关闭后不再注册，数据保留。" },
                    { type: "text", path: ["name"], label: "显示名称", hint: "默认使用供应商 ID。" },
                    { type: "select", path: ["protocol"], label: "上游协议", options: ["responses", "chat", "anthropic"], def: "responses", rerender: true, hint: "决定请求路径：/responses、/chat/completions 或 /messages。" },
                    { type: "text", path: ["icon"], label: "图标 URL / 路径", hint: "留空则自动获取站点图标。" },
                    ...(provider ? [{ type: "templates", path: ["templates"], label: "引用模板", wide: true, hint: "按顺序覆盖全局设置，供应商自身优先。" }] : []),
                ] },
            { title: "连接", desc: "上游地址、请求头与传输选项。", fields: [
                    { type: "urls", path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址（如 /v1），多个地址按顺序故障转移。" },
                    { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "不要放 Authorization，认证使用密钥。" },
                    B(["http1Only"], "强制 HTTP/1.1", "仅对本供应商生效。", { def: false }),
                    B(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭会跳过证书校验，仅用于自签名的开发环境。", { def: true }),
                    { type: "int", path: ["timeoutMs"], label: "静默超时（ms）", min: 0, def: 120000, hint: "两个事件之间的最长等待，0 为不限。" },
                ] },
            { title: "余额查询", desc: "选择余额接口样式，账号卡片里的 balance_key 随之切换。", fields: [
                    { type: "balance", path: ["balance"], label: "余额显示", def: "openai", hint: "选择余额查询接口样式；默认使用 OpenAI style。仅用于显示，不影响路由或推理。" },
                ] },
            { title: "供应商签到", desc: "选择签到方式，账号卡片里的 cred 随所选预设切换。", fields: [
                    { type: "checkin", path: ["checkin"], label: "签到方式", wide: true, hint: "签到策略可全局或按模板继承；签到凭据需通过每个 API key 对象的 cred 单独绑定，有凭据的账号参与签到。" },
                ] },
            { title: "账号与密钥", desc: "同一供应商下的每个 API key / 池注册为独立 Magpie auth 账号。", fields: [
                    { type: "keyConfig", path: ["key"], label: "API key / 账号池", wide: true, hint: "可填写账号 ID、显示名称、cred（签到凭据）和 balance_key（余额令牌）；账号池可添加多把密钥并分别绑定凭据。cred 与 balance_key 的填写方式随上方签到预设和余额方式自动切换。" },
                ] },
            { title: "模型", desc: "自动获取、ID 列表或手动声明。", fields: [{ type: "models", path: ["models"], label: "模型列表", wide: true, noReset: false }] },
            { title: "压缩策略", desc: "触发条件、保留比例与提示词。", fields: [
                    { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "消息数超过该值才压缩；0 或留空表示不压缩。" },
                    { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5, hint: "压缩后保留 maxMessages 的此比例（0–1）。" },
                    { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩整个历史；留空则禁用。" },
                    B(["enablePack"], "启用 pack", "最后一级压缩；关闭后全部失败会返回 422。", { def: true }),
                    B(["compactionNotice"], "压缩后输出提示", "压缩成功后先输出一条提示。", { def: false }),
                    { type: "int", path: ["maxRequests"], label: "session ID 轮换（请求数）", min: 0, max: 100000, def: 0, hint: "每成功推理这么多次后更换 session ID。" },
                    { type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, hint: "提示模型节约上下文，仅在 maxMessages > 0 时注入。" },
                ] },
            { title: "摘要", desc: "摘要阶段的服务、模型与限额。", collapsed: true, fields: [
                    B(["summary", "enabled"], "启用摘要", "关闭后跳过摘要阶段。", { def: true }),
                    { type: "providerRef", path: ["summary", "provider"], label: "摘要服务", hint: "默认使用当前供应商，也可选其他已启用的供应商。" },
                    { type: "text", path: ["summary", "model"], label: "摘要模型", hint: "别名或实际 ID；所选供应商未配置 models 时必填。" },
                    { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
                    { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 表示不限制，由上游决定。" },
                    { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
                    { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "替换默认摘要提示词；留空使用默认值。" },
                ] },
            { title: "Responses 原生压缩", desc: "仅 responses 协议使用。", collapsed: true, note: protocol !== undefined && protocol !== "responses" ? "仅 responses 协议生效。" : "", fields: [
                    B(["responses", "enabled"], "启用原生压缩", "关闭后跳过原生压缩，直接进入摘要。", { def: true }),
                    { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
                    { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
                ] },
            { title: "搜索与传输", desc: "联网搜索与 WebSocket 能力声明。", collapsed: true, fields: [
                    B(["enableSearch"], "通用搜索", "向 Magpie 注册搜索能力，支持 responses 和 anthropic。", { def: false, disabled: protocol === "chat" }),
                    B(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主可能不转发，详见 README。", { def: false, disabled: responsesOnly() }),
                    B(["enableWebSocket"], "WebSocket 传输", "仅 responses；声明支持 WebSocket 传输。", { def: false, disabled: responsesOnly() }),
                ] },
            { title: "诊断与存储", desc: "诊断日志与对话状态目录。", collapsed: true, fields: [
                    B(["diagnostics"], "诊断日志", "记录结构与压缩结果到 diagnostics.jsonl，不含正文和凭据。", { def: false }),
                    { type: "int", path: ["diagnosticsRetentionHours"], label: "诊断日志保留时长（小时）", min: 1, max: 8760, def: 24, hint: "写入日志时自动清理过期记录，默认保留 24 小时。" },
                    { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "存放对话状态，每个供应商需使用独立目录；同一供应商的后续账号自动使用子目录。留空使用默认位置。" },
                ] },
        ];
    }
    function renderField(ctx, def) {
        switch (def.type) {
            case "urls": return urlOrKeyField(ctx, def);
            case "keyConfig": return keyConfigField(ctx, def);
            case "headers": return headersField(ctx, def);
            case "prompt": return promptField(ctx, def);
            case "templates": return templatesField(ctx, def);
            case "models": return modelsField(ctx, def);
            case "checkin": return checkinField(ctx, def);
            default: return simple(ctx, def);
        }
    }
    function renderForm(selection) {
        const { kind, name } = selection;
        const layer = layerOf(selection);
        const provider = kind === "provider";
        const ctx = { kind, layer, name, set: (path, value) => setPath(layer, path, value), inherited: provider ? mergedFor(state.options, { templates: layer.templates }) : kind === "template" ? state.options.global ?? {} : {} };
        const protocol = provider ? (layer.protocol ?? ctx.inherited.protocol ?? "responses") : (layer.protocol ?? ctx.inherited.protocol);
        const title = kind === "global" ? "全局设置" : kind === "template" ? `模板：${name}` : (layer.name || name);
        const intro = kind === "global" ? "所有供应商共用的默认值，供应商或模板中的同名选项优先。"
            : kind === "template" ? "可复用的配置片段，由供应商引用。"
                : `供应商 ID：${name}`;
        const identityRow = kind === "global" ? null : h("div", { class: "field wide" }, h("div", { class: "field-head" }, h("label", {}, kind === "provider" ? "供应商 ID" : "模板名称")), h("input", { type: "text", value: name, spellcheck: "false", onchange: (e) => renameEntry(kind, name, e.target.value, e.target) }), h("p", { class: "hint" }, kind === "provider" ? "小写字母、数字、_ 或 -；修改后旧会话状态将无法恢复。" : "重命名会同步更新引用它的供应商。"), h("span", { class: "error-text", role: "alert" }));
        const actions = kind === "provider" ? [h("button", { type: "button", class: "secondary", onclick: () => duplicateProvider(name) }, "复制"), armed("删除", () => removeEntry(kind, name))]
            : kind === "template" ? [armed("删除", () => removeEntry(kind, name))] : [];
        errorSlots = new Map();
        const defs = sections(kind, protocol);
        const scopeErrors = errorsFor(scopeOf(state.sel));
        const ids = defs.map((_, i) => `sec-${i}`);
        // 折叠卡片：用户手动展开/收起优先；否则有已填写的值或校验问题时自动展开。
        const sectionOpen = (s) => scopeErrors.some((e) => s.fields.some((f) => e.field.startsWith(f.path.join("."))))
            || (state.open.has(s.title) ? state.open.get(s.title) : s.fields.some((f) => getPath(layer, f.path) !== undefined));
        const jump = (index) => {
            const el = document.getElementById(ids[index]);
            if (!el)
                return;
            if (el.tagName === "DETAILS")
                el.open = true;
            el.scrollIntoView();
        };
        const head = (s) => [h("h3", {}, s.title), s.desc ? h("p", { class: "card-desc" }, s.desc) : null];
        const body = (s) => [s.note ? h("p", { class: "hint warn" }, s.note) : null, h("div", { class: "grid" }, s.fields.map((f) => renderField(ctx, f)))];
        const card = (s, index) => s.collapsed
            ? h("details", { class: "card collapsible", id: ids[index], open: sectionOpen(s), ontoggle: (e) => state.open.set(s.title, e.target.open) }, h("summary", {}, head(s)), body(s))
            : h("section", { class: "card", id: ids[index] }, head(s), body(s));
        fill(main, h("div", { class: "page-head" }, h("div", {}, h("h2", {}, title), h("p", { class: "intro" }, intro)), h("div", { class: "actions" }, actions)), h("nav", { class: "jump", "aria-label": "页内导航" }, defs.map((s, index) => h("button", { type: "button", class: "chip-link", onclick: () => jump(index) }, s.title))), identityRow ? h("section", { class: "card" }, h("h3", {}, kind === "provider" ? "标识" : "名称"), h("div", { class: "grid" }, identityRow)) : null, defs.map(card));
    }
    // ---------- JSON 源码 ----------
    const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
    const escapeHtml = (text) => text.replace(/[&<>]/g, (c) => ESC[c]);
    // 轻量 JSON 高亮：键、字符串、数字、布尔/null、标点，按词法切分而不解析。
    function highlight(text) {
        const re = /("(?:\\.|[^"\\\n])*"?)(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b|([{}[\],:])/g;
        let out = "", last = 0, m;
        while ((m = re.exec(text))) {
            out += escapeHtml(text.slice(last, m.index));
            const cls = m[1] !== undefined ? (m[2] ? "tk-key" : "tk-str") : m[3] !== undefined ? "tk-num" : m[4] !== undefined ? "tk-lit" : "tk-punc";
            out += `<span class="${cls}">${escapeHtml(m[1] !== undefined ? m[1] : m[0])}</span>` + (m[2] ? `<span class="tk-punc">${escapeHtml(m[2])}</span>` : "");
            last = re.lastIndex;
        }
        return out + escapeHtml(text.slice(last)) + "\n ";
    }
    // 仅做词法着色，容忍未完成的输入；所有源码先转义，不解析 HTML 或执行 JS。
    function highlightJavascript(text) {
        const re = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\])*'?|`(?:\\[\s\S]|[^`\\])*`?|\b(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|let|new|of|return|static|super|switch|this|throw|try|typeof|var|void|while|yield)\b|\b(?:true|false|null|undefined)\b|\b(?:0[xob][\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?n?)\b|[{}[\]();,.:]/gi;
        let out = "", last = 0;
        for (const match of text.matchAll(re)) {
            const token = match[0];
            const cls = token.startsWith("//") || token.startsWith("/*") ? "tk-comment" : /^["'`]/.test(token) ? "tk-str"
                : /^\d/.test(token) ? "tk-num" : /^(true|false|null|undefined)$/.test(token) ? "tk-lit"
                    : /^[\w]+$/.test(token) ? "tk-key" : "tk-punc";
            out += escapeHtml(text.slice(last, match.index)) + `<span class="${cls}">${escapeHtml(token)}</span>`;
            last = match.index + token.length;
        }
        return out + escapeHtml(text.slice(last)) + "\n ";
    }
    function javascriptEditor(value, label, placeholder, onChange) {
        const pre = h("pre", { class: "mono", "aria-hidden": "true" });
        const area = h("textarea", { class: "mono", spellcheck: "false", wrap: "off", "aria-label": label,
            autocapitalize: "off", autocomplete: "off", value, placeholder,
            oninput() { paint(); onChange(area.value); },
            onscroll() { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; } });
        const paint = () => { pre.innerHTML = highlightJavascript(area.value); pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; };
        paint();
        return h("div", { class: "json-editor code-editor" }, pre, area);
    }
    function renderJson() {
        errorSlots = new Map();
        const pre = h("pre", { class: "json-hl mono", "aria-hidden": "true" });
        const area = h("textarea", { id: "json", class: "mono json-input", spellcheck: "false", wrap: "off", "aria-label": "JSON 源码", value: state.jsonText, oninput(e) {
                state.jsonText = e.target.value;
                paint();
                try {
                    const parsed = JSON.parse(state.jsonText);
                    if (!isObj(parsed))
                        throw new Error("最外层必须是 JSON 对象");
                    state.options = parsed;
                    showStatus("");
                }
                catch (error) {
                    showStatus(`JSON 格式错误：${error.message}`, "error");
                }
                touch();
            }, onscroll() { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; } });
        const paint = () => { pre.innerHTML = highlight(area.value); pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; };
        paint();
        fill(main, h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "JSON 源码"), h("p", { class: "intro" }, "直接编辑完整配置，仅支持严格 JSON（不含注释）。")), h("div", { class: "actions" }, h("button", { type: "button", class: "secondary", onclick() { if (applyJson()) {
                state.jsonText = JSON.stringify(pruned(state.options), null, 2);
                area.value = state.jsonText;
                paint();
                showStatus("已载入表单。");
                touch();
            } } }, "应用"))), h("section", { class: "card" }, h("div", { class: "json-editor" }, pre, area)));
    }
    function applyJson() {
        try {
            const parsed = JSON.parse(state.jsonText);
            if (!isObj(parsed))
                throw new Error("最外层必须是 JSON 对象");
            state.options = parsed;
            showStatus("");
            return true;
        }
        catch (error) {
            showStatus(`JSON 格式错误：${error.message}`, "error");
            return false;
        }
    }
    function renderMain() {
        renderVersion++;
        ensureSelection();
        const top = main.scrollTop, y = window.scrollY;
        if (state.sel.kind === "json")
            renderJson();
        else
            renderForm(state.sel);
        main.scrollTop = top;
        if (y)
            window.scrollTo(0, y);
    }
    // ---------- 保存 / 还原 ----------
    async function save() {
        if (state.sel.kind === "json" && !applyJson())
            return;
        touch();
        if (state.errors.length) {
            const first = state.errors[0];
            showStatus(`有 ${state.errors.length} 个问题，无法保存：${first.scope === "root" ? "" : first.scope.replace(/^[a-z]+:?/, "") + " · "}${first.field ? first.field + " " : ""}${first.message}`, "error");
            const cut = first.scope.indexOf(":"), kind = cut < 0 ? first.scope : first.scope.slice(0, cut), name = cut < 0 ? "" : first.scope.slice(cut + 1);
            if (kind !== "root" && state.sel.kind !== "json" && scopeOf(state.sel) !== first.scope)
                select(kind === "global" ? { kind } : { kind: kind, name });
            return;
        }
        saveButton.disabled = true;
        showStatus("正在保存…");
        try {
            const payload = pruned(state.options);
            const saved = await magpie.options.set(payload);
            state.options = clone(saved ?? payload);
            state.saved = JSON.stringify(pruned(state.options));
            ensureSelection();
            if (state.sel.kind === "json")
                state.jsonText = JSON.stringify(pruned(state.options), null, 2);
            renderMain();
            touch();
            showStatus("已保存，重新加载插件后生效。", "ok");
        }
        catch (error) {
            showStatus(`保存失败：${error.message ?? error}`, "error");
            touch();
        }
    }
    async function migrateAndSave() {
        if (state.sel.kind === "json" && !applyJson())
            return;
        try {
            const result = L.migrateLegacyCheckinCredentials(state.options);
            state.options = result.options;
            if (state.sel.kind === "json")
                state.jsonText = JSON.stringify(pruned(state.options), null, 2);
            renderMain();
            touch();
            showStatus(`已迁移 ${result.accounts} 个 API key 账号的签到凭据，正在保存…`);
            await save();
        }
        catch (error) {
            showStatus(`迁移失败：${error.message ?? error}`, "error");
        }
    }
    async function revert() {
        state.options = JSON.parse(state.saved);
        if (state.sel.kind === "json")
            state.jsonText = JSON.stringify(state.options, null, 2);
        showStatus("");
        renderMain();
        touch();
    }
    saveButton.addEventListener("click", save);
    revertButton.addEventListener("click", revert);
    migrateButton.addEventListener("click", migrateAndSave);
    addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        if (!saveButton.disabled)
            save();
    } });
    addEventListener("beforeunload", (e) => { if (dirtyNow()) {
        e.preventDefault();
        e.returnValue = "";
    } });
    try {
        const loaded = await magpie.options.get();
        state.options = isObj(loaded) ? clone(loaded) : {};
        state.saved = JSON.stringify(pruned(state.options));
    }
    catch (error) {
        showStatus(`读取配置失败：${error.message ?? error}`, "error");
        saveButton.disabled = true;
        return;
    }
    const firstProvider = Object.keys(isObj(state.options.providers) ? state.options.providers : {})[0];
    state.sel = firstProvider ? { kind: "provider", name: firstProvider } : { kind: "global" };
    renderMain();
    touch();
})().catch((error) => {
    const status = document.getElementById("status");
    if (status) {
        status.textContent = `页面初始化失败：${error.message ?? error}`;
        status.className = "error";
    }
});
