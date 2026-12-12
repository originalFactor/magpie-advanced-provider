(async function init() {
  await magpie.ready;
  const L = globalThis.AutocompactLogic;
  const { ID_RE, isObj, clone, getPath, setPath, renameKey, asList, mergedFor, validateAll } = L;

  const $ = (id) => document.getElementById(id);
  const sidebar = $("sidebar"), main = $("main"), status = $("status"), saveButton = $("save"), revertButton = $("revert");

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs ?? {})) {
      if (value == null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
      else if (["value", "checked", "disabled", "selected"].includes(key)) el[key] = value;
      else el.setAttribute(key, value === true ? "" : value);
    }
    const add = (kid) => {
      if (kid == null || kid === false) return;
      if (Array.isArray(kid)) kid.forEach(add);
      else el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    };
    kids.forEach(add);
    return el;
  }

  // 原生 replaceChildren 会把 null / false 当作文本 "null" 插入，这里先展平并过滤。
  function fill(el, ...kids) {
    el.replaceChildren(...kids.flat(Infinity).filter((kid) => kid != null && kid !== false));
  }

  const state = { options: {}, saved: "", sel: { kind: "global" }, errors: [], jsonText: "" };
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
    if (sel.kind === "global") return (o.global ??= {});
    if (sel.kind === "template") return o.templates?.[sel.name];
    if (sel.kind === "provider") return o.providers?.[sel.name];
    return undefined;
  }
  function ensureSelection() {
    if (state.sel.kind !== "json" && !layerOf(state.sel)) state.sel = { kind: "global" };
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
    if (!dirty && status.className === "") showStatus("");
  }
  const dirtyNow = () => JSON.stringify(pruned(state.options)) !== state.saved;
  function pruned(options) {
    const copy = clone(options);
    if (isObj(copy.global) && !Object.keys(copy.global).length) delete copy.global;
    return copy;
  }
  const errorsFor = (scope) => state.errors.filter((e) => e.scope === scope);

  // ---------- 侧边栏 ----------
  function renderSidebar() {
    const o = state.options;
    const item = (sel, label, extra = {}) => {
      const active = state.sel.kind === sel.kind && state.sel.name === sel.name;
      const count = sel.kind === "json" ? 0 : errorsFor(scopeOf(sel)).length;
      return h("button", { type: "button", class: `nav-item${active ? " active" : ""}${extra.off ? " off" : ""}`, onclick: () => select(sel) },
        extra.dot !== undefined ? h("span", { class: `dot${extra.dot ? " on" : ""}`, "aria-hidden": "true" }) : null,
        h("span", { class: "nav-label" }, label),
        extra.tag ? h("span", { class: "tag" }, extra.tag) : null,
        count ? h("span", { class: "badge", title: `${count} 个问题` }, count) : null);
    };
    const templates = Object.keys(isObj(o.templates) ? o.templates : {});
    const providers = Object.entries(isObj(o.providers) ? o.providers : {});
    fill(sidebar, 
      item({ kind: "global" }, "全局设置"),
      h("div", { class: "nav-head" }, h("span", {}, "模板"), h("button", { type: "button", class: "mini", title: "新建模板", onclick: addTemplate }, "＋")),
      ...templates.map((name) => item({ kind: "template", name }, name)),
      templates.length ? null : h("p", { class: "nav-empty" }, "暂无模板"),
      h("div", { class: "nav-head" }, h("span", {}, `供应商 ${providers.length}/${L.MAX_PROVIDERS}`), h("button", { type: "button", class: "mini", title: "新建供应商", onclick: addProvider }, "＋")),
      ...providers.map(([id, cfg]) => item({ kind: "provider", name: id }, (isObj(cfg) && cfg.name) || id,
        { dot: isObj(cfg) && cfg.enabled !== false, off: isObj(cfg) && cfg.enabled === false, tag: isObj(cfg) ? cfg.protocol : undefined })),
      providers.length ? null : h("p", { class: "nav-empty" }, "暂无供应商，点击 ＋ 新建"),
      h("div", { class: "nav-head" }, h("span", {}, "高级")),
      item({ kind: "json" }, "JSON 源码"));
  }

  function select(sel) {
    if (state.sel.kind === "json" && sel.kind !== "json" && !applyJson()) return;
    state.sel = sel;
    if (sel.kind === "json") state.jsonText = JSON.stringify(pruned(state.options), null, 2);
    renderMain();
    touch();
    main.scrollTop = 0; window.scrollTo(0, 0);
  }

  // ---------- 新建 / 删除 / 重命名 ----------
  function uniqueName(base, taken) {
    if (!Object.hasOwn(taken, base)) return base;
    for (let i = 2; ; i++) if (!Object.hasOwn(taken, `${base}-${i}`)) return `${base}-${i}`;
  }
  function addTemplate() {
    state.options.templates = isObj(state.options.templates) ? state.options.templates : {};
    const name = uniqueName("template", state.options.templates);
    state.options.templates[name] = {};
    select({ kind: "template", name });
  }
  function addProvider() {
    state.options.providers = isObj(state.options.providers) ? state.options.providers : {};
    if (Object.keys(state.options.providers).length >= L.MAX_PROVIDERS) return showStatus(`最多支持 ${L.MAX_PROVIDERS} 个供应商`, "error");
    const id = uniqueName("provider", state.options.providers);
    state.options.providers[id] = { name: "新供应商", protocol: "responses" };
    select({ kind: "provider", name: id });
  }
  function duplicateProvider(id) {
    const id2 = uniqueName(`${id}-copy`, state.options.providers);
    state.options.providers[id2] = clone(state.options.providers[id]);
    select({ kind: "provider", name: id2 });
  }
  function removeEntry(kind, name) {
    if (kind === "provider") {
      delete state.options.providers[name];
      for (const cfg of Object.values(state.options.providers)) if (isObj(cfg?.summary) && cfg.summary.provider === name) delete cfg.summary.provider;
    } else {
      delete state.options.templates[name];
      for (const cfg of Object.values(state.options.providers ?? {})) if (Array.isArray(cfg?.templates)) {
        cfg.templates = cfg.templates.filter((t) => t !== name);
        if (!cfg.templates.length) delete cfg.templates;
      }
    }
    select({ kind: "global" });
  }
  function renameEntry(kind, from, to, input) {
    to = to.trim();
    const bucket = kind === "provider" ? state.options.providers : state.options.templates;
    if (to === from) return;
    if (!to || (kind === "provider" && !ID_RE.test(to)) || Object.hasOwn(bucket, to)) {
      input.value = from;
      showStatus(!to ? "名称不能为空" : Object.hasOwn(bucket, to) ? `“${to}” 已存在` : "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头", "error");
      return;
    }
    renameKey(bucket, from, to);
    for (const cfg of Object.values(state.options.providers ?? {})) {
      if (kind === "template" && Array.isArray(cfg?.templates)) cfg.templates = cfg.templates.map((t) => (t === from ? to : t));
      if (kind === "provider" && isObj(cfg?.summary) && cfg.summary.provider === from) cfg.summary.provider = to;
    }
    state.sel = { kind, name: to };
    showStatus("");
    renderMain(); touch();
  }
  // 破坏性操作需要再点一次确认。
  function armed(label, action, className = "danger") {
    let timer;
    const button = h("button", { type: "button", class: className, onclick() {
      if (button.dataset.armed) { clearTimeout(timer); action(); return; }
      button.dataset.armed = "1"; button.textContent = "再点一次确认";
      timer = setTimeout(() => { delete button.dataset.armed; button.textContent = label; }, 3000);
    } }, label);
    return button;
  }

  // ---------- 字段控件 ----------
  const numberOf = (input) => (input.value.trim() === "" ? undefined : Number(input.value));
  const textOf = (input) => (input.value === "" ? undefined : input.value);

  function field(ctx, def, control) {
    const key = def.path.join(".");
    const slot = h("span", { class: "error-text", role: "alert" });
    errorSlots.set(key, slot);
    const own = getPath(ctx.layer, def.path) !== undefined;
    const reset = own && !def.noReset
      ? h("button", { type: "button", class: "link", title: "清除此项，恢复继承或默认值", onclick() { ctx.set(def.path, undefined); renderMain(); touch(); } }, "重置")
      : null;
    return h("div", { class: `field${def.wide ? " wide" : ""}${def.disabled ? " disabled" : ""}` },
      h("div", { class: "field-head" }, h("label", {}, def.label), reset),
      control,
      def.hint ? h("p", { class: "hint" }, def.hint) : null,
      slot);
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
      case "json": {
        const raw = value === undefined ? "" : JSON.stringify(value, null, 2);
        return h("textarea", { rows: def.rows ?? 5, placeholder: "{ \"pool-name\": [\"key\"] }", spellcheck: "false", class: "mono", value: raw,
          onchange(e) { try { const parsed = e.target.value.trim() ? JSON.parse(e.target.value) : undefined; if (parsed !== undefined && !isObj(parsed)) throw new Error("必须是对象"); e.target.classList.remove("bad"); commit(parsed); }
            catch (error) { e.target.classList.add("bad"); showStatus(`${def.label} JSON 无效：${error.message}`, "error"); } } });
      }
      case "int": case "ratio":
        return h("input", { type: "number", value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1", oninput: (e) => commit(numberOf(e.target)) });
      case "bool": {
        const current = value === undefined ? "" : String(value);
        const inheritedBool = inherit === undefined ? def.def : inherit;
        const base = inheritLabel(ctx, def, inheritedBool).replace(String(inheritedBool), inheritedBool ? "开启" : "关闭");
        return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value === "true") },
          h("option", { value: "", selected: current === "" }, base),
          h("option", { value: "true", selected: current === "true" }, "开启"),
          h("option", { value: "false", selected: current === "false" }, "关闭"));
      }
      case "select":
        return h("select", { onchange: (e) => { commit(e.target.value === "" ? undefined : e.target.value); if (def.rerender) renderMain(); } },
          h("option", { value: "", selected: value === undefined }, inheritLabel(ctx, def, inherit)),
          def.options.map((o) => h("option", { value: o, selected: value === o }, o)));
      case "balance": {
        const inheritedBalance = inherit;
        const choiceOf = (v) => v === true || v === "openai" ? "openai"
          : v === false || v === "none" ? "none" : v === "sub2api" ? "sub2api" : undefined;
        const display = (v) => choiceOf(v) === "openai" ? "OpenAI style"
          : choiceOf(v) === "sub2api" ? "Sub2API style" : choiceOf(v) === "none" ? "不获取" : "无效配置";
        const current = value === undefined ? "" : choiceOf(value) ?? "__invalid_balance__";
        const balanceLabel = isInheritedScope(ctx) ? `继承（${display(inheritedBalance)}）` : `默认（${display(inheritedBalance)}）`;
        return h("select", { "aria-label": def.label, onchange: (e) => {
          if (e.target.value === "__invalid_balance__") return;
          commit(e.target.value === "" ? undefined : e.target.value);
        } },
          h("option", { value: "", selected: current === "" }, balanceLabel),
          h("option", { value: "openai", selected: current === "openai" }, "OpenAI style"),
          h("option", { value: "sub2api", selected: current === "sub2api" }, "Sub2API style"),
          h("option", { value: "none", selected: current === "none" }, "不获取"),
          current === "__invalid_balance__" ? h("option", { value: "__invalid_balance__", selected: true }, `无效配置（${String(value)}）`) : null);
      }
      case "providerRef": {
        const ids = Object.entries(state.options.providers ?? {}).filter(([id, c]) => id !== ctx.name && isObj(c) && c.enabled !== false).map(([id]) => id);
        const inherited = getPath(ctx.inherited, def.path);
        const stale = value !== undefined && !ids.includes(value);
        const ownLabel = isInheritedScope(ctx) ? `继承（${inherited ?? "当前供应商本身"}）` : "默认（当前供应商本身）";
        return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value) },
          h("option", { value: "", selected: value === undefined }, ownLabel),
          stale ? h("option", { value, selected: true }, `${value}（不可用）`) : null,
          ids.map((id) => h("option", { value: id, selected: value === id }, id)));
      }
      default: throw new Error(`未知字段类型 ${def.type}`);
    }
  }

  const simple = (ctx, def) => field(ctx, def, control(ctx, def));

  // 字符串列表（baseURL / key / models 数组）。
  function listEditor(ctx, def, { write, read }) {
    const wrap = h("div", { class: "list" });
    const rows = () => read();
    const render = () => {
      const stored = rows(), items = stored.length ? stored : [""];
      fill(wrap, 
        ...items.map((item, i) => {
          const input = h("input", { type: def.secret ? "password" : "text", value: item, autocomplete: "off", spellcheck: "false", placeholder: def.placeholder ?? "",
            ...(def.secret ? { "aria-label": i === 0 ? (def.ariaLabel ?? def.label) : `${def.ariaLabel ?? def.label} ${i + 1}` } : {}),
            oninput: (e) => { const next = rows(); next[i] = e.target.value; write(next); touch(); } });
          return h("div", { class: "row" }, input,
            def.secret ? h("button", { type: "button", class: "icon", title: "显示/隐藏", onclick() { input.type = input.type === "password" ? "text" : "password"; } }, "👁") : null,
            h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = rows(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"));
        }),
        h("button", { type: "button", class: "ghost", onclick() { const next = rows(); next.push(""); write(next); render(); touch(); } }, def.addLabel));
    };
    render();
    return wrap;
  }

  function urlOrKeyField(ctx, def) {
    const names = def.path[0] === "key" ? ["key", "apiKey"].filter((n) => ctx.layer[n] !== undefined) : [def.path[0]];
    if (!names.length) names.push(def.path[0]);
    const read = () => asList(ctx.layer[names[0]]).map(String);
    const write = (items) => {
      const value = items.length === 0 || (items.length === 1 && items[0] === "") ? undefined : items.length === 1 ? items[0] : items;
      for (const n of names) ctx.set([n], value);
    };
    return field(ctx, def, listEditor(ctx, def, { read, write }));
  }

  // 名称/值成对列表。read 返回 [[名称, 值], ...]，write 接收同样的结构。
  function kvList(read, write, addLabel) {
    const wrap = h("div", { class: "list" });
    const render = () => {
      fill(wrap,
        ...read().map(([name, value], i) => h("div", { class: "row" },
          h("input", { type: "text", value: name, placeholder: "名称", spellcheck: "false", "aria-label": "名称", onchange(e) { const next = read(); next[i][0] = e.target.value; write(next); touch(); } }),
          h("input", { type: "text", value, placeholder: "值", spellcheck: "false", "aria-label": "值", oninput(e) { const next = read(); next[i][1] = e.target.value; write(next); touch(); } }),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = read(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"))),
        h("button", { type: "button", class: "ghost", onclick() {
          const next = read(); let name = "x-header", k = 2;
          while (next.some(([n]) => n === name)) name = `x-header-${k++}`;
          next.push([name, ""]); write(next); render(); touch();
        } }, addLabel));
    };
    render();
    return wrap;
  }

  function keyPoolsField(ctx, def) {
    const wrap = h("div", { class: "key-pools" });
    const pools = () => isObj(ctx.layer.keyPools) ? ctx.layer.keyPools : {};
    const write = (next) => ctx.set(["keyPools"], Object.keys(next).length ? next : undefined);
    const render = () => {
      fill(wrap, ...Object.entries(pools()).map(([name, raw], index) => {
        const keys = Array.isArray(raw) ? raw : [raw];
        const card = h("div", { class: "key-pool" });
        const keyRows = h("div", { class: "list" });
        const renderKeys = () => fill(keyRows, ...keys.map((key, i) => h("div", { class: "row" },
          h("input", { type: "password", value: key, autocomplete: "off", spellcheck: "false", placeholder: "sk-…", "aria-label": `${name} 密钥 ${i + 1}`,
            oninput(e) { keys[i] = e.target.value; write({ ...pools(), [name]: keys }); touch(); } }),
          h("button", { type: "button", class: "icon", title: "移除密钥", onclick() { keys.splice(i, 1); write({ ...pools(), [name]: keys }); render(); touch(); } }, "✕"))),
          h("button", { type: "button", class: "ghost", onclick() { keys.push(""); write({ ...pools(), [name]: keys }); render(); touch(); } }, "添加密钥"));
        const nameInput = h("input", { type: "text", value: name, placeholder: "池名称", spellcheck: "false", "aria-label": `密钥池 ${index + 1} 名称`,
          onchange(e) { const nextName = e.target.value.trim(); if (!nextName || (nextName !== name && Object.hasOwn(pools(), nextName))) { e.target.value = name; showStatus("密钥池名称不能为空或重复", "error"); return; }
            const next = {}; for (const [key, value] of Object.entries(pools())) next[key === name ? nextName : key] = value; write(next); render(); touch(); } });
        renderKeys();
        fill(card, h("div", { class: "row" }, nameInput,
          h("button", { type: "button", class: "icon", title: "移除密钥池", onclick() { const next = { ...pools() }; delete next[name]; write(next); render(); touch(); } }, "✕")), keyRows);
        return card;
      }), h("button", { type: "button", class: "ghost", onclick() { let name = "pool", i = 2; while (Object.hasOwn(pools(), name)) name = `pool-${i++}`; write({ ...pools(), [name]: [""] }); render(); touch(); } }, "添加密钥池"));
    };
    render();
    return field(ctx, def, wrap);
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
      if (v === "custom" && !area.value) area.value = getPath(ctx.layer, def.path);
      area.hidden = v !== "custom"; touch();
    } },
      h("option", { value: "", selected: mode === "" }, isInheritedScope(ctx) ? `继承（${inheritedMode}）` : "默认（关闭）"),
      h("option", { value: "off", selected: mode === "off" }, "关闭"),
      h("option", { value: "builtin", selected: mode === "builtin" }, "使用内置提示词"),
      h("option", { value: "custom", selected: mode === "custom" }, "自定义"));
    return field(ctx, def, h("div", { class: "stack" }, select, area));
  }

  function checkinField(ctx, def) {
    if (state.sel.kind === "template") ctx = { ...ctx, inherited: state.options.global ?? {} };
    const set = ctx.set;
    ctx = { ...ctx, set(path, value) {
      if (path.length === 1 && path[0] === "checkin" && value === undefined) {
        const bucket = { ...stash.get(ctx.layer) };
        delete bucket.checkin; delete bucket.checkinCustomType;
        stash.set(ctx.layer, bucket);
      }
      if (path.length === 2 && path[0] === "checkin" && path[1] === "credential" && value === undefined)
        set(["checkin", "credentials"], undefined);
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
      if (next === "custom" && bucket.checkinCustomType === "module") bucket.checkinCustomType = "code";
      const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
      if (isObj(current)) bucket.checkin = clone(current);
      if (customOrLegacy(current)) bucket.checkinCustomType = current.type;
      stash.set(ctx.layer, bucket);
      const previous = isObj(current) ? current : bucket.checkin ?? inherited;
      ctx.set(["checkin"], L.checkinForMode(previous, next === "custom" ? (bucket.checkinCustomType === "module" ? "code" : bucket.checkinCustomType ?? "custom") : next));
      renderMain(); touch();
    };
    const picker = h("select", { "aria-label": "签到方式", onchange: (e) => switchMode(e.target.value) },
      h("option", { value: "", selected: mode === "" }, isInheritedScope(ctx) ? `继承（${label(inherited)}）` : `默认（${label(inherited)}）`),
      h("option", { value: "disabled", selected: mode === "disabled" }, "关闭"),
      h("option", { value: "preset", selected: mode === "preset" }, "预设"),
      h("option", { value: "custom", selected: mode === "custom" }, "自定义"),
      !["", "disabled", "preset", "custom"].includes(mode) ? h("option", { value: mode ?? "invalid", selected: true }, "无效配置，请选择方式") : null);
    const active = isObj(effective), preset = effective?.type === "preset", custom = customOrLegacy(effective), code = effective?.type === "code";
    const omniai = preset && effective.preset === "omniai";
    const apikeyCasa = preset && effective.preset === "apikey-casa";
    const agentrouter = preset && effective.preset === "agentrouter";
    const zenshi = preset && effective.preset === "zenshi";
    const legacy = effective?.type === "module";
    const sourceDef = { path: ["checkin", "source"], label: code ? "异步函数体（source）" : "模块代码（source）", wide: true,
      hint: code ? "只填写 async function(ctx) 的函数体，可用 await / return；不要填写 export、完整函数或函数表达式。上传文件会切换为模块代码。"
        : "填写或上传 UTF-8 JS / MJS 模块，需 export default async function(ctx)。内容随配置保存，不依赖本地路径；不支持相对路径导入。" };
    let uploadRequest = 0;
    const source = custom && !legacy ? javascriptEditor(effective.source ?? "", sourceDef.label,
      code ? "const response = await ctx.fetch(\"checkin\", { method: \"POST\", headers: ctx.headers });\nreturn { outcome: response.ok ? \"done\" : \"failed\" };" : "export default async function(ctx) {\n  return { outcome: \"done\" };\n}",
      (value) => { uploadRequest++; ctx.set(["checkin", "source"], value); touch(); }) : null;
    const version = renderVersion;
    const fileInput = custom ? h("input", { type: "file", accept: ".js,.mjs,text/javascript,application/javascript", "aria-label": "上传签到文件",
      async onchange(e) {
        const file = e.target.files?.[0];
        const request = ++uploadRequest;
        if (!file) return;
        try {
          if (!/\.(?:m?js)$/i.test(file.name)) throw new Error("请选择 .js 或 .mjs 文件");
          const text = (await file.text()).replace(/^﻿/, "");
          if (version !== renderVersion || request !== uploadRequest) return;
          if (!text.trim()) throw new Error("文件内容为空，请选择包含签到模块代码的文件");
          const current = L.mergeConfig({ checkin: clone(inherited) }, ctx.layer.checkin === undefined ? {} : { checkin: ctx.layer.checkin }).checkin;
          ctx.set(["checkin"], { ...L.checkinForMode(current, "upload"), source: text });
          renderMain(); touch(); showStatus("已载入文件，请检查代码后保存配置。");
        } catch (error) {
          if (version === renderVersion && request === uploadRequest) showStatus(error.message === "请选择 .js 或 .mjs 文件" || error.message?.startsWith("文件内容为空") ? error.message : "读取文件失败，请重新选择文件。", "error");
        } finally { e.target.value = ""; }
      } }) : null;
    return h("div", { class: "field wide stack" },
      field(ctx, def, picker),
      preset ? field(ctx, { path: ["checkin", "preset"], label: "签到预设", wide: true,
        hint: agentrouter ? "AgentRouter 在 GitHub 登录时发放每日奖励，没有独立签到接口。credential 填 GitHub 登录 Cookie（需包含 user_session 或 __Host-user_session_same_site），只发往 github.com；不校验 GitHub 账号与当前 AgentRouter 账号是否一致。支持多个 Cookie 逐一签到。Base URL 必须为 HTTPS 站点根或 /v1。"
          : omniai ? "OmniAI 每日签到：credential 填写网页 refresh token；首次换取 access token 后持久化，过期自动续期。仅访问首个 Base URL 的同源面板，不自动登录；refresh token 失效需手动更新。"
            : zenshi ? "Zenshi 每日签到和点数宝箱：credential 填写 zenshi_session 网页 Cookie；仅访问固定 Zenshi 官方站点，先确认账户与签到状态，再提交一次并回读确认；随后最多开启 20 次免费宝箱机会。不购买机会；使用北京时间日界限的本地防重标记；不支持 API Key 登录。"
              : apikeyCasa ? "apikey.casa 每日签到：credential 填写网页 refresh token；首次换取 access token 后持久化，收到明确 401 时刷新并重试一次。仅访问首个 Base URL 的同源面板，不自动登录；refresh token 失效需手动更新。"
              : "使用首个 Base URL 的同源面板 API 完成当日签到及有限次数的抽奖、开盲盒；credential 直接填写网页 refresh token，首次签到获取 access token。轮换后的令牌保存在私有签到状态，不回写原始配置；refresh token 失效需手动更新。" },
      h("select", { "aria-label": "签到预设", onchange(e) { ctx.set(["checkin", "preset"], e.target.value); renderMain(); touch(); } },
        h("option", { value: "xingchi", selected: effective.preset === "xingchi" }, "Xingchi（签到+抽奖+盲盒）"),
        h("option", { value: "omniai", selected: omniai }, "OmniAI（refresh token 签到）"),
        h("option", { value: "apikey-casa", selected: apikeyCasa }, "apikey.casa（每日签到）"),
        h("option", { value: "agentrouter", selected: agentrouter }, "AgentRouter（GitHub OAuth 签到）"),
        h("option", { value: "zenshi", selected: zenshi }, "Zenshi（网页 Cookie 每日签到）"),
        ! ["xingchi", "omniai", "apikey-casa", "agentrouter", "zenshi"].includes(effective.preset) ? h("option", { value: effective.preset ?? "", selected: true }, "请选择有效预设") : null)) : null,
      custom ? field(ctx, { path: ["checkin", "type"], label: "自定义方式", wide: true, hint: "函数体与模块共用 source，切换后请按对应格式检查代码。" },
        h("select", { "aria-label": "自定义方式", onchange: (e) => switchMode(e.target.value) },
          h("option", { value: "code", selected: code }, "异步函数体"),
          h("option", { value: "upload", selected: effective.type === "upload" }, "模块代码（支持上传）"),
          legacy ? h("option", { value: "legacy", selected: true, disabled: true }, "旧配置（请上传文件替换）") : null)) : null,
      custom ? h("div", { class: "stack" },
        h("label", { class: "inline" }, "上传签到文件", fileInput),
        h("p", { class: "hint" }, "选择 .js / .mjs 文件会替换 source 并切换为模块代码；仅在浏览器读取，保存配置后由宿主执行。"),
        legacy ? h("p", { class: "hint warn" }, "当前配置仍引用旧本地模块，未修改时继续兼容。页面不再编辑文件路径，请上传文件替换，或切换到代码方式。") : null) : null,
      custom ? h("p", { class: "hint warn" }, "仅运行你信任的代码：签到在 Magpie 宿主执行，不是沙箱，可访问凭据及宿主资源。配置页只做语法高亮，不导入或执行代码。") : null,
      active ? field(ctx, { path: ["checkin", "credential"], label: "签到凭据（credential）", ariaLabel: "签到凭据（credential）", wide: true,
        hint: preset ? (agentrouter
          ? "GitHub 登录 Cookie，需包含 user_session 或 __Host-user_session_same_site；不是 AgentRouter 站点 Cookie、API Key 或站点访问令牌。不会校验 GitHub 登录账号与当前 AgentRouter 账号是否相同，请确认 Cookie 对应账号。可添加多组 Cookie 逐一签到。"
          : zenshi ? "Zenshi 网页 Cookie，需包含 zenshi_session；不是 API key。仅向 https://zenshi.cc.cd 发送此 Cookie。签到前校验平台账户与当日状态，POST 后回读确认，并在 stateDir/checkin-attempts/ 保存每日防重标记。"
            : `${omniai ? "OmniAI" : apikeyCasa ? "apikey.casa" : "Xingchi"} 网页 refresh token，必填；不是 API key。首次签到时换取 access token，令牌轮换和过期续期由预设自动处理并保存在私有签到状态。旧版单个 credential 自动显示为一行；可添加多行依次签到。`)
          : "可选的面板网页 access JWT，不是 API key；脚本通过 ctx.credential 读取（未配置时为空字符串）。旧版单个 credential 自动显示为一行；可添加多行依次调用脚本。清空输入会显式覆盖继承，重置恢复继承。" },
        listEditor(ctx, { secret: true, label: "签到凭据（credential）", ariaLabel: "签到凭据（credential）", addLabel: "添加签到凭据", placeholder: preset ? (agentrouter ? "GitHub 登录 Cookie（user_session=…）" : zenshi ? "Zenshi 网页 Cookie（zenshi_session=…，必填）" : `${omniai ? "OmniAI" : apikeyCasa ? "apikey.casa" : "Xingchi"} 网页 refresh token（必填）`) : "可选凭据" }, {
          read: () => {
            const local = ctx.layer.checkin;
            if (Array.isArray(local?.credentials)) return local.credentials.map(String);
            if (typeof local?.credential === "string") return [local.credential];
            return asList(effective?.credentials ?? effective?.credential).map(String);
          },
          write: (items) => {
            if (items.length === 1) { ctx.set(["checkin", "credentials"], undefined); ctx.set(["checkin", "credential"], items[0]); }
            else if (items.length > 1) { ctx.set(["checkin", "credential"], undefined); ctx.set(["checkin", "credentials"], items); }
            else { ctx.set(["checkin", "credentials"], undefined); ctx.set(["checkin", "credential"], ""); }
          },
        })) : null,
      active && !preset ? field(ctx, { path: ["checkin", "refreshToken"], label: "刷新令牌（refreshToken）", wide: true,
        hint: "可选；脚本通过 ctx.refreshToken 读取（未配置时为空字符串），自定义签到不会自动刷新令牌。清空输入会显式覆盖继承，重置恢复继承。" },
        h("input", { type: "password", "aria-label": "刷新令牌（refreshToken）", autocomplete: "off", spellcheck: "false", value: effective.refreshToken ?? "",
          placeholder: "可选网页刷新令牌", oninput(e) { ctx.set(["checkin", "refreshToken"], e.target.value); touch(); } })) : null,
      custom && !legacy ? field(ctx, sourceDef, source) : null,
      active ? simple(ctx, { type: "int", path: ["checkin", "timeoutMs"], label: "签到超时（ms）", min: 100, def: 15000, hint: "至少 100 的整数，默认 15000；0 不允许。留空继承或使用默认值。" }) : null,
      custom ? h("details", {}, h("summary", {}, "ctx 与返回结果约定"),
        h("div", { class: "stack" },
          h("p", { class: "hint" }, "ctx 包含 id、baseURL、baseURLs、protocol、key、keys、credential、refreshToken、headers（Headers）、provider（宿主描述）、signal 和 fetch。ctx.credential 与 ctx.refreshToken 为配置的签到凭据和刷新令牌，未配置时为空字符串；不会自动用作请求认证，自定义签到不会自动刷新。"),
          h("p", { class: "hint" }, "ctx.fetch 将相对路径解析到首个 API 根地址，沿用超时、http1Only 和 TLS 设置，redirect 为 error。它不会自动添加认证；如需认证，请显式传入 headers: ctx.headers。"),
          h("p", { class: "hint" }, "返回 { outcome: \"done\" } 等结果。Magpie outcome：claimed、done、ineligible、inactive、captcha、failed。错误默认返回安全提示，不回显凭据。"))) : null);
  }

  function templatesField(ctx, def) {
    const wrap = h("div", { class: "list" });
    const names = () => Object.keys(isObj(state.options.templates) ? state.options.templates : {});
    const read = () => asList(ctx.layer.templates).map(String);
    const write = (items) => ctx.set(["templates"], items.length ? items : undefined);
    const render = () => {
      const chosen = read(), free = names().filter((n) => !chosen.includes(n));
      fill(wrap, 
        ...chosen.map((name, i) => h("div", { class: "row chip" }, h("span", { class: "grow" }, `${i + 1}. ${name}`),
          h("button", { type: "button", class: "icon", title: "上移", disabled: i === 0, onclick() { const n = read(); [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); renderMain(); touch(); } }, "↑"),
          h("button", { type: "button", class: "icon", title: "下移", disabled: i === chosen.length - 1, onclick() { const n = read(); [n[i + 1], n[i]] = [n[i], n[i + 1]]; write(n); renderMain(); touch(); } }, "↓"),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const n = read(); n.splice(i, 1); write(n); renderMain(); touch(); } }, "✕"))),
        free.length ? h("select", { onchange(e) { if (!e.target.value) return; write([...read(), e.target.value]); renderMain(); touch(); } },
          h("option", { value: "" }, chosen.length ? "追加模板…" : "选择模板…"), free.map((n) => h("option", { value: n }, n))) : null,
        !chosen.length && !free.length ? h("p", { class: "hint" }, "暂无模板，可在侧边栏新建。") : null);
    };
    render();
    return field(ctx, def, wrap);
  }

  // 模型：自动获取 / ID 列表 / 手动声明。
  function modelsField(ctx, def) {
    const wrap = h("div", { class: "stack" });
    const mode = () => (ctx.layer.models === undefined ? "auto" : Array.isArray(ctx.layer.models) ? "list" : "object");
    const render = () => {
      const m = mode(), bucket = stash.get(ctx.layer) ?? {};
      const picker = h("select", { onchange(e) {
        const next = e.target.value, current = ctx.layer.models;
        stash.set(ctx.layer, { ...bucket, [m]: clone(current) });
        if (next === "auto") ctx.set(["models"], undefined);
        else if (next === "list") ctx.set(["models"], bucket.list ?? (isObj(current) ? Object.entries(current).map(([k, v]) => v?.id ?? k) : []));
        else ctx.set(["models"], bucket.object ?? (Array.isArray(current) ? Object.fromEntries(current.map((id) => [id, { id }])) : {}));
        render(); touch();
      } },
        h("option", { value: "auto", selected: m === "auto" }, "自动获取"),
        h("option", { value: "list", selected: m === "list" }, "模型 ID 列表"),
        h("option", { value: "object", selected: m === "object" }, "手动声明"));
      const body = m === "list"
        ? listEditor(ctx, { addLabel: "添加模型 ID", placeholder: "上游实际模型 ID" }, { read: () => asList(ctx.layer.models).map(String), write: (items) => { ctx.layer.models = items; } })
        : m === "object" ? objectModels(ctx, render) : h("p", { class: "hint" }, "从上游 /models 获取模型，并自动补齐元数据。");
      fill(wrap, picker, body);
    };
    render();
    return field(ctx, def, wrap);
  }

  // ---------- pi catalog ----------
  // 页面运行在 connect-src 'none' 的沙箱里不能联网，所以读取随包发布的离线快照 catalog.js
  // （由 scripts/update-catalog.mjs 从公开目录生成）。保持 async，调用处无需改动。
  async function loadCatalog() {
    const snapshot = globalThis.PiCatalog;
    if (!isObj(snapshot?.data)) throw new Error("离线快照缺失，请运行 node scripts/update-catalog.mjs");
    return snapshot.data;
  }
  const catalogIds = (catalog) => [...new Set(Object.values(catalog).flatMap((models) => (isObj(models) ? Object.keys(models) : [])))].sort();
  const MODALITIES = { input: ["text", "image", "audio", "video", "pdf"], output: ["text", "image", "audio", "video"] };

  // 手动声明模型：覆盖 Magpie 模型元数据的全部字段，并可从 pi catalog 补全。
  function objectModels(ctx) {
    const wrap = h("div", { class: "models" });
    const models = () => ctx.layer.models;
    const settings = { overwrite: false };
    const note = h("p", { class: "hint", role: "status" });
    const datalist = h("datalist", { id: `catalog-ids-${Math.random().toString(36).slice(2)}` });

    const say = (message, bad = false) => { note.textContent = message; note.className = bad ? "hint warn" : "hint"; };
    async function run(button, task) {
      const label = button.textContent;
      button.disabled = true; button.textContent = "加载中…";
      try { await task(); } catch (error) { say(`读取 catalog 失败：${error.message ?? error}`, true); }
      finally { if (button.isConnected) { button.disabled = false; button.textContent = label; } }
    }
    function lookup(catalog, alias) {
      const model = models()[alias];
      const cfg = { id: ctx.name, baseURL: mergedFor(state.options, ctx.layer).baseURL };
      const source = L.findCatalogModel(catalog, model.id ?? alias, cfg) ?? (model.id ? L.findCatalogModel(catalog, alias, cfg) : undefined);
      return source && { meta: L.catalogMetadata(source, alias), provider: source.provider };
    }
    const done = (message) => { render(); touch(); say(message); };

    const render = () => {
      fill(wrap, note, datalist,
        h("div", { class: "model-toolbar" },
          h("button", { type: "button", class: "secondary small", onclick(e) {
            run(e.currentTarget, async () => {
              const catalog = await loadCatalog(), aliases = Object.keys(models()), missing = [];
              let changed = 0, matched = 0;
              for (const alias of aliases) {
                const found = lookup(catalog, alias);
                if (!found) { missing.push(alias); continue; }
                matched++; changed += L.fillModel(models()[alias], found.meta, settings.overwrite);
              }
              done(`已补全 ${matched}/${aliases.length} 个模型（${changed} 项）${missing.length ? `，未找到：${missing.join("、")}` : ""}。`);
            });
          } }, "补全全部"),
          h("label", { class: "check" }, h("input", { type: "checkbox", checked: settings.overwrite, onchange: (e) => { settings.overwrite = e.target.checked; } }), "覆盖已有值"),
          h("span", { class: "hint grow" }, `默认只补空白字段，数据为 pi catalog ${globalThis.PiCatalog?.generatedAt ?? ""} 快照。`)),
        ...Object.entries(models()).map(([alias, model]) => modelCard(alias, model)),
        h("div", { class: "model-toolbar add" },
          h("button", { type: "button", class: "ghost", onclick() {
            const id = uniqueName("model", models());
            models()[id] = { name: id }; render(); touch();
          } }, "添加模型"),
          h("input", { type: "text", list: datalist.id, placeholder: "catalog 模型 ID，如 gpt-5", spellcheck: "false", "aria-label": "catalog 模型 ID",
            onfocus() { if (!datalist.children.length) loadCatalog().then((catalog) => { if (!datalist.children.length) datalist.append(...catalogIds(catalog).map((id) => h("option", { value: id }))); }).catch(() => {}); } }),
          h("button", { type: "button", class: "secondary small", onclick(e) {
            const input = e.currentTarget.previousElementSibling, id = input.value.trim();
            if (!id) return say("请先输入模型 ID", true);
            run(e.currentTarget, async () => {
              const catalog = await loadCatalog(), alias = uniqueName(id, models());
              models()[alias] = alias === id ? {} : { id };
              const found = lookup(catalog, alias);
              if (found) L.fillModel(models()[alias], found.meta, false);
              else models()[alias].name = alias;
              input.value = "";
              done(found ? `已添加 ${alias}（${found.provider}）。` : `已添加 ${alias}，catalog 中无此模型。`);
            });
          } }, "添加并补全")));
    };

    function modelCard(alias, model) {
      const cur = () => models()[alias];
      const json = h("textarea", { rows: 10, spellcheck: "false", value: JSON.stringify(model, null, 2), class: "mono", "aria-label": `${alias} 完整 JSON`,
        onchange(e) {
          try { const parsed = JSON.parse(e.target.value); if (!isObj(parsed)) throw new Error("必须是对象"); models()[alias] = parsed; render(); touch(); }
          catch (error) { json.classList.add("bad"); showStatus(`模型 ${alias} 的 JSON 无效：${error.message}`, "error"); }
        } });
      const sync = () => { json.value = JSON.stringify(cur(), null, 2); json.classList.remove("bad"); touch(); };
      const text = (label, path, placeholder, className = "grow") => h("label", { class: `inline ${className}` }, label,
        h("input", { type: "text", value: getPath(model, path) ?? "", placeholder, spellcheck: "false", oninput: (e) => { setPath(cur(), path, textOf(e.target)); sync(); } }));
      const num = (label, path, step = "1") => h("label", { class: "inline" }, label,
        h("input", { type: "number", min: "0", step, value: getPath(model, path) ?? "", oninput: (e) => { setPath(cur(), path, numberOf(e.target)); sync(); } }));
      const tri = (label, key, fallback) => h("label", { class: "inline" }, label,
        h("select", { onchange(e) { setPath(cur(), [key], e.target.value === "" ? undefined : e.target.value === "true"); sync(); } },
          h("option", { value: "", selected: model[key] === undefined }, `默认（${fallback ? "是" : "否"}）`),
          h("option", { value: "true", selected: model[key] === true }, "是"),
          h("option", { value: "false", selected: model[key] === false }, "否")));
      // 勾选集合：已知选项加上配置里已有的其他值，避免未知值被静默丢弃。
      const chips = (label, known, current, toggle) => {
        const shown = [...known, ...current.filter((value) => !known.includes(value))];
        return h("fieldset", { class: "chips" }, h("legend", {}, label),
          shown.map((value) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: current.includes(value), onchange(e) { toggle(value, e.target.checked); sync(); } }), value)));
      };
      const poolNames = Object.keys(mergedFor(state.options, ctx.layer).keyPools ?? {});
      const currentPools = asList(model.keyPools ?? model.keyPool).map(String);
      const poolSelection = poolNames.length ? chips("可用密钥池（留空表示全部）", poolNames, currentPools, (pool, on) => {
        const selected = asList(cur().keyPools ?? cur().keyPool).map(String).filter((value) => value !== pool);
        if (on) selected.push(pool);
        delete cur().keyPool;
        setPath(cur(), ["keyPools"], selected.length ? selected : undefined);
      }) : null;
      const modality = (kind, label) => {
        const path = ["modalities", kind];
        return chips(label, MODALITIES[kind], asList(getPath(model, path)).map(String), (value, on) => {
          const list = asList(getPath(cur(), path)).map(String).filter((v) => v !== value);
          if (on) list.push(value);
          setPath(cur(), path, list.length ? list : undefined);
        });
      };
      const variantKeys = isObj(model.variants) ? Object.keys(model.variants) : [];
      const variants = chips("推理档位（variants）", L.LEVELS, variantKeys, (level, on) => {
        const next = isObj(cur().variants) ? { ...cur().variants } : {};
        if (on) next[level] ??= {}; else delete next[level];
        setPath(cur(), ["variants"], Object.keys(next).length ? next : undefined);
      });
      const headers = kvList(
        () => (isObj(cur().headers) ? Object.entries(cur().headers) : []),
        (entries) => { setPath(cur(), ["headers"], entries.length ? Object.fromEntries(entries) : undefined); sync(); }, "添加请求头");
      const options = h("textarea", { rows: 4, spellcheck: "false", class: "mono", placeholder: "{ }", "aria-label": `${alias} options`,
        value: isObj(model.options) ? JSON.stringify(model.options, null, 2) : "",
        onchange(e) {
          const raw = e.target.value.trim();
          try {
            const parsed = raw === "" ? undefined : JSON.parse(raw);
            if (parsed !== undefined && !isObj(parsed)) throw new Error("必须是对象");
            setPath(cur(), ["options"], parsed); e.target.classList.remove("bad"); sync();
          } catch (error) { e.target.classList.add("bad"); showStatus(`模型 ${alias} 的 options 无效：${error.message}`, "error"); }
        } });

      return h("div", { class: "model" },
        h("div", { class: "row" },
          h("label", { class: "inline grow" }, "别名", h("input", { type: "text", value: alias, spellcheck: "false", onchange(e) {
            const to = e.target.value.trim();
            if (!to || (to !== alias && Object.hasOwn(models(), to))) { e.target.value = alias; return showStatus(!to ? "别名不能为空" : `别名 ${to} 已存在`, "error"); }
            if (to !== alias) { renameKey(models(), alias, to); render(); touch(); } } })),
          text("上游模型 ID", ["id"], alias),
          h("button", { type: "button", class: "icon", title: "移除模型", onclick() { delete models()[alias]; render(); touch(); } }, "✕")),
        text("显示名称", ["name"], alias),
        poolSelection,
        h("div", { class: "model-grid" },
          tri("工具调用", "tool_call", true), tri("推理", "reasoning", false), tri("temperature", "temperature", true), tri("附件", "attachment", false)),
        h("div", { class: "model-grid" }, num("上下文上限（token）", ["limit", "context"]), num("输出上限（token）", ["limit", "output"])),
        h("div", { class: "model-grid wide-chips" }, modality("input", "输入模态"), modality("output", "输出模态")),
        h("div", { class: "model-grid" },
          num("输入价格", ["cost", "input"], "any"), num("输出价格", ["cost", "output"], "any"),
          num("缓存读取价格", ["cost", "cache", "read"], "any"), num("缓存写入价格", ["cost", "cache", "write"], "any")),
        h("p", { class: "hint" }, "价格为每百万 token 的美元数。"),
        variants,
        h("div", { class: "stack" }, h("span", { class: "inline-title" }, "请求头（headers）"), headers),
        h("div", { class: "stack" }, h("span", { class: "inline-title" }, "选项（options）"), options),
        h("div", { class: "row model-actions" },
          h("button", { type: "button", class: "secondary small", onclick(e) {
            run(e.currentTarget, async () => {
              const found = lookup(await loadCatalog(), alias);
              if (!found) return say(`catalog 中没有 ${cur().id ?? alias}，可尝试“供应商/模型 ID”。`, true);
              const count = L.fillModel(cur(), found.meta, settings.overwrite);
              done(count ? `已补全 ${alias} 的 ${count} 项（${found.provider}）。` : `${alias} 没有可补全的字段。`);
            });
          } }, "补全")),
        h("details", {}, h("summary", {}, "完整 JSON"), json));
    }

    render();
    return wrap;
  }

  // ---------- 表单布局 ----------
  const B = (path, label, hint, extra = {}) => ({ type: "bool", path, label, hint, ...extra });
  function sections(kind, protocol) {
    const provider = kind === "provider";
    const responsesOnly = () => protocol !== undefined && protocol !== "responses";
    const out = [];
    if (provider) out.push({ title: "基本", fields: [
      { type: "bool", path: ["enabled"], label: "启用", def: true, hint: "关闭后不再注册，数据保留。" },
      { type: "text", path: ["name"], label: "显示名称", hint: "默认使用供应商 ID。" },
      { type: "select", path: ["protocol"], label: "上游协议", options: ["responses", "chat", "anthropic"], def: "responses", rerender: true, hint: "决定请求路径：/responses、/chat/completions 或 /messages。" },
      { type: "text", path: ["icon"], label: "图标 URL / 路径", hint: "留空则自动获取站点图标。" },
      { type: "templates", path: ["templates"], label: "引用模板", wide: true, hint: "按顺序覆盖全局设置，供应商自身优先。" },
    ] });
    out.push({ title: "连接", fields: [
      { type: "urls", path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址（如 /v1），多个地址按顺序故障转移。" },
      { type: "keys", path: ["key"], label: "密钥", wide: true, secret: true, addLabel: "添加备用密钥", placeholder: "sk-…", hint: "多个密钥按顺序轮换；也可在下方定义多个按模型选择的密钥池。" },
      { type: "keyPools", path: ["keyPools"], label: "密钥池", wide: true, hint: "按池分组管理密钥；模型可选择一个或多个池，未指定时所有池均可用。" },
      { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "不要放 Authorization，认证使用密钥。" },
      B(["http1Only"], "强制 HTTP/1.1", "仅对本供应商生效。", { def: false }),
      B(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭会跳过证书校验，仅用于自签名的开发环境。", { def: true }),
      { type: "int", path: ["timeoutMs"], label: "静默超时（ms）", min: 0, def: 120000, hint: "两个事件之间的最长等待，0 为不限。" },
    ] });
    out.push({ title: "模型", fields: [{ type: "models", path: ["models"], label: "模型列表", wide: true, noReset: false }] });
    out.push({ title: "压缩策略", fields: [
      { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: 0, hint: "消息数超过该值才压缩；0 或留空表示不压缩。" },
      { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5, hint: "压缩后保留 maxMessages 的此比例（0–1）。" },
      { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "保留比例超过此值时强制压缩整个历史；留空则禁用。" },
      B(["enablePack"], "启用 pack", "最后一级压缩；关闭后全部失败会返回 422。", { def: true }),
      B(["compactionNotice"], "压缩后输出提示", "压缩成功后先输出一条提示。", { def: false }),
      { type: "int", path: ["maxRequests"], label: "session ID 轮换（请求数）", min: 0, max: 100000, def: 0, hint: "每成功推理这么多次后更换 session ID。" },
      { type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, hint: "提示模型节约上下文，仅在 maxMessages > 0 时注入。" },
    ] });
    out.push({ title: "摘要", fields: [
      B(["summary", "enabled"], "启用摘要", "关闭后跳过摘要阶段。", { def: true }),
      { type: "providerRef", path: ["summary", "provider"], label: "摘要服务", hint: "默认使用当前供应商，也可选其他已启用的供应商。" },
      { type: "text", path: ["summary", "model"], label: "摘要模型", hint: "别名或实际 ID；所选供应商未配置 models 时必填。" },
      { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
      { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 表示不限制，由上游决定。" },
      { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
      { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "替换默认摘要提示词；留空使用默认值。" },
    ] });
    out.push({ title: "Responses 原生压缩", note: protocol !== undefined && protocol !== "responses" ? "仅 responses 协议生效。" : "", fields: [
      B(["responses", "enabled"], "启用原生压缩", "关闭后跳过原生压缩，直接进入摘要。", { def: true }),
      { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
      { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
    ] });
    out.push({ title: "能力", fields: [
      { type: "balance", path: ["balance"], label: "余额显示", def: "openai", hint: "选择余额查询接口样式；默认使用 OpenAI style。仅用于显示，不影响路由或推理。" },
      B(["enableSearch"], "通用搜索", "向 Magpie 注册搜索能力，支持 responses 和 anthropic。", { def: false, disabled: protocol === "chat" }),
      B(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主可能不转发，详见 README。", { def: false, disabled: responsesOnly() }),
      B(["enableWebSocket"], "WebSocket 传输", "仅 responses；声明支持 WebSocket 传输。", { def: false, disabled: responsesOnly() }),
    ] });
    out.push({ title: "供应商签到", fields: [
      { type: "checkin", path: ["checkin"], label: "签到方式", wide: true, hint: "全局 → 引用模板（按顺序）→ 供应商递归合并；重置恢复继承，关闭会覆盖继承的签到配置。选择预设或自定义，切换保留凭据与草稿。" },
    ] });
    out.push({ title: "诊断与存储", fields: [
      B(["diagnostics"], "诊断日志", "记录结构与压缩结果到 diagnostics.jsonl，不含正文和凭据。", { def: false }),
      { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "存放对话状态，每个供应商需使用独立目录；留空使用默认位置。" },
    ] });
    return out;
  }

  function renderField(ctx, def) {
    switch (def.type) {
      case "urls": case "keys": return urlOrKeyField(ctx, def);
      case "json": return control(ctx, def);
      case "keyPools": return keyPoolsField(ctx, def);
      case "headers": return headersField(ctx, def);
      case "prompt": return promptField(ctx, def);
      case "templates": return templatesField(ctx, def);
      case "models": return modelsField(ctx, def);
      case "checkin": return checkinField(ctx, def);
      default: return simple(ctx, def);
    }
  }

  function renderForm() {
    const { kind, name } = state.sel;
    const layer = layerOf(state.sel);
    const provider = kind === "provider";
    const ctx = { kind, layer, name, set: (path, value) => setPath(layer, path, value), inherited: provider ? mergedFor(state.options, { templates: layer.templates }) : kind === "template" ? state.options.global ?? {} : {} };
    const protocol = provider ? (layer.protocol ?? ctx.inherited.protocol ?? "responses") : (layer.protocol ?? ctx.inherited.protocol);
    const title = kind === "global" ? "全局设置" : kind === "template" ? `模板：${name}` : (layer.name || name);
    const intro = kind === "global" ? "所有供应商共用的默认值，供应商或模板中的同名选项优先。"
      : kind === "template" ? "可复用的配置片段，由供应商引用。"
      : `供应商 ID：${name}`;
    const identityRow = kind === "global" ? null : h("div", { class: "field wide" },
      h("div", { class: "field-head" }, h("label", {}, kind === "provider" ? "供应商 ID" : "模板名称")),
      h("input", { type: "text", value: name, spellcheck: "false", onchange: (e) => renameEntry(kind, name, e.target.value, e.target) }),
      h("p", { class: "hint" }, kind === "provider" ? "小写字母、数字、_ 或 -；修改后旧会话状态将无法恢复。" : "重命名会同步更新引用它的供应商。"),
      h("span", { class: "error-text", role: "alert" }));
    const actions = kind === "provider" ? [h("button", { type: "button", class: "secondary", onclick: () => duplicateProvider(name) }, "复制"), armed("删除", () => removeEntry(kind, name))]
      : kind === "template" ? [armed("删除", () => removeEntry(kind, name))] : [];
    errorSlots = new Map();
    const defs = sections(kind, protocol);
    fill(main, 
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, title), h("p", { class: "intro" }, intro)), h("div", { class: "actions" }, actions)),
      identityRow ? h("section", { class: "card" }, h("h3", {}, kind === "provider" ? "标识" : "名称"), h("div", { class: "grid" }, identityRow)) : null,
      ...defs.map((s) => h("section", { class: "card" }, h("h3", {}, s.title), s.note ? h("p", { class: "hint warn" }, s.note) : null,
        h("div", { class: "grid" }, s.fields.map((f) => renderField(ctx, f))))));
  }

  // ---------- JSON 源码 ----------
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
  const escapeHtml = (text) => text.replace(/[&<>]/g, (c) => ESC[c]);
  // 轻量 JSON 高亮：键、字符串、数字、布尔/null、标点。输入未必合法，所以按词法切分而不解析。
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
        if (!isObj(parsed)) throw new Error("最外层必须是 JSON 对象");
        state.options = parsed; showStatus("");
      } catch (error) { showStatus(`JSON 格式错误：${error.message}`, "error"); }
      touch();
    }, onscroll() { pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; } });
    const paint = () => { pre.innerHTML = highlight(area.value); pre.scrollTop = area.scrollTop; pre.scrollLeft = area.scrollLeft; };
    paint();
    fill(main,
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "JSON 源码"), h("p", { class: "intro" }, "直接编辑完整配置，仅支持严格 JSON（不含注释）。")),
        h("div", { class: "actions" }, h("button", { type: "button", class: "secondary", onclick() { if (applyJson()) { state.jsonText = JSON.stringify(pruned(state.options), null, 2); area.value = state.jsonText; paint(); showStatus("已载入表单。"); touch(); } } }, "应用"))),
      h("section", { class: "card" }, h("div", { class: "json-editor" }, pre, area)));
  }
  function applyJson() {
    try {
      const parsed = JSON.parse(state.jsonText);
      if (!isObj(parsed)) throw new Error("最外层必须是 JSON 对象");
      state.options = parsed;
      showStatus("");
      return true;
    } catch (error) {
      showStatus(`JSON 格式错误：${error.message}`, "error");
      return false;
    }
  }

  function renderMain() {
    renderVersion++;
    ensureSelection();
    const top = main.scrollTop;
    if (state.sel.kind === "json") renderJson(); else renderForm();
    main.scrollTop = top;
  }

  // ---------- 保存 / 还原 ----------
  async function save() {
    if (state.sel.kind === "json" && !applyJson()) return;
    touch();
    if (state.errors.length) {
      const first = state.errors[0];
      showStatus(`有 ${state.errors.length} 个问题，无法保存：${first.scope === "root" ? "" : first.scope.replace(/^[a-z]+:?/, "") + " · "}${first.field ? first.field + " " : ""}${first.message}`, "error");
      const cut = first.scope.indexOf(":"), kind = cut < 0 ? first.scope : first.scope.slice(0, cut), name = cut < 0 ? "" : first.scope.slice(cut + 1);
      if (kind !== "root" && state.sel.kind !== "json" && scopeOf(state.sel) !== first.scope) select(kind === "global" ? { kind } : { kind, name });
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
      if (state.sel.kind === "json") state.jsonText = JSON.stringify(pruned(state.options), null, 2);
      renderMain(); touch();
      showStatus("已保存，重新加载插件后生效。", "ok");
    } catch (error) {
      showStatus(`保存失败：${error.message ?? error}`, "error");
      touch();
    }
  }
  async function revert() {
    state.options = JSON.parse(state.saved);
    if (state.sel.kind === "json") state.jsonText = JSON.stringify(state.options, null, 2);
    showStatus("");
    renderMain(); touch();
  }

  saveButton.addEventListener("click", save);
  revertButton.addEventListener("click", revert);
  addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); if (!saveButton.disabled) save(); } });
  addEventListener("beforeunload", (e) => { if (dirtyNow()) { e.preventDefault(); e.returnValue = ""; } });

  try {
    const loaded = await magpie.options.get();
    state.options = isObj(loaded) ? clone(loaded) : {};
    state.saved = JSON.stringify(pruned(state.options));
  } catch (error) {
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
