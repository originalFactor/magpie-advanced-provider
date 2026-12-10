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
      showStatus(!to ? "名称不能为空" : Object.hasOwn(bucket, to) ? `“${to}” 已存在` : "ID 只能含小写字母、数字、下划线或连字符，且以字母或数字开头", "error");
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

  function control(ctx, def) {
    const value = getPath(ctx.layer, def.path);
    const inherit = inheritedText(ctx, def.path);
    const placeholder = def.placeholder ?? (inherit !== undefined && typeof inherit !== "object" ? `继承：${inherit}` : def.def !== undefined ? `默认：${def.def}` : "");
    const commit = (v) => { ctx.set(def.path, v); touch(); };
    switch (def.type) {
      case "text":
        return h("input", { type: "text", value: value ?? "", placeholder, spellcheck: "false", oninput: (e) => commit(textOf(e.target)) });
      case "textarea":
        return h("textarea", { rows: def.rows ?? 4, placeholder, spellcheck: "false", value: value ?? "", oninput: (e) => commit(textOf(e.target)) });
      case "int": case "ratio":
        return h("input", { type: "number", value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1", oninput: (e) => commit(numberOf(e.target)) });
      case "bool": {
        const current = value === undefined ? "" : String(value);
        const base = inherit !== undefined ? `继承（${inherit ? "开启" : "关闭"}）` : `默认（${def.def ? "开启" : "关闭"}）`;
        return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value === "true") },
          h("option", { value: "", selected: current === "" }, base),
          h("option", { value: "true", selected: current === "true" }, "开启"),
          h("option", { value: "false", selected: current === "false" }, "关闭"));
      }
      case "select":
        return h("select", { onchange: (e) => { commit(e.target.value === "" ? undefined : e.target.value); if (def.rerender) renderMain(); } },
          h("option", { value: "", selected: value === undefined }, inherit !== undefined ? `继承（${inherit}）` : `默认（${def.def}）`),
          def.options.map((o) => h("option", { value: o, selected: value === o }, o)));
      case "providerRef": {
        const ids = Object.entries(state.options.providers ?? {}).filter(([id, c]) => id !== ctx.name && isObj(c) && c.enabled !== false).map(([id]) => id);
        const stale = value !== undefined && !ids.includes(value);
        return h("select", { onchange: (e) => commit(e.target.value === "" ? undefined : e.target.value) },
          h("option", { value: "", selected: value === undefined }, "当前供应商本身"),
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

  function headersField(ctx, def) {
    const wrap = h("div", { class: "list" });
    const read = () => (isObj(getPath(ctx.layer, def.path)) ? Object.entries(getPath(ctx.layer, def.path)) : []);
    const write = (entries) => ctx.set(def.path, entries.length ? Object.fromEntries(entries) : undefined);
    const render = () => {
      const entries = read();
      fill(wrap, 
        ...entries.map(([name, value], i) => h("div", { class: "row" },
          h("input", { type: "text", value: name, placeholder: "名称", spellcheck: "false", onchange(e) { const next = read(); next[i][0] = e.target.value; write(next); touch(); } }),
          h("input", { type: "text", value, placeholder: "值", spellcheck: "false", oninput(e) { const next = read(); next[i][1] = e.target.value; write(next); touch(); } }),
          h("button", { type: "button", class: "icon", title: "移除", onclick() { const next = read(); next.splice(i, 1); write(next); render(); touch(); } }, "✕"))),
        h("button", { type: "button", class: "ghost", onclick() { const next = read(); let n = "x-header", k = 2; while (next.some(([name]) => name === n)) n = `x-header-${k++}`; next.push([n, ""]); write(next); render(); touch(); } }, "添加请求头"));
    };
    render();
    return field(ctx, def, wrap);
  }

  function promptField(ctx, def) {
    const value = getPath(ctx.layer, def.path);
    const mode = value === undefined ? "" : value === false ? "off" : value === true ? "builtin" : "custom";
    const area = h("textarea", { rows: 4, spellcheck: "false", value: typeof value === "string" ? value : "", placeholder: "自定义提示词；{n} 会替换为 maxMessages",
      oninput: (e) => { ctx.set(def.path, e.target.value === "" ? "" : e.target.value); touch(); } });
    area.hidden = mode !== "custom";
    const select = h("select", { onchange(e) {
      const v = e.target.value;
      ctx.set(def.path, v === "" ? undefined : v === "off" ? false : v === "builtin" ? true : (area.value || "当前自动压缩窗口为 {n} 条消息，工具调用和结果也计数。超过窗口后历史会自动压缩，请减少工具调用轮次，尽量批量调用工具。"));
      if (v === "custom" && !area.value) area.value = getPath(ctx.layer, def.path);
      area.hidden = v !== "custom"; touch();
    } },
      h("option", { value: "", selected: mode === "" }, "默认（关闭）"),
      h("option", { value: "off", selected: mode === "off" }, "关闭"),
      h("option", { value: "builtin", selected: mode === "builtin" }, "使用内置提示词"),
      h("option", { value: "custom", selected: mode === "custom" }, "自定义"));
    return field(ctx, def, h("div", { class: "stack" }, select, area));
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
        !chosen.length && !free.length ? h("p", { class: "hint" }, "还没有模板，可在侧边栏“模板”旁点击 ＋ 新建。") : null);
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
        h("option", { value: "auto", selected: m === "auto" }, "自动从上游 /models 获取"),
        h("option", { value: "list", selected: m === "list" }, "指定模型 ID 列表（元数据自动补齐）"),
        h("option", { value: "object", selected: m === "object" }, "手动声明（别名与完整元数据）"));
      const body = m === "list"
        ? listEditor(ctx, { addLabel: "添加模型 ID", placeholder: "上游实际模型 ID" }, { read: () => asList(ctx.layer.models).map(String), write: (items) => { ctx.layer.models = items; } })
        : m === "object" ? objectModels(ctx, render) : h("p", { class: "hint" }, "将使用本供应商的密钥和请求头请求 GET /models，并从 pi.dev 补齐元数据。");
      fill(wrap, picker, body);
    };
    render();
    return field(ctx, def, wrap);
  }

  function objectModels(ctx, rerender) {
    const wrap = h("div", { class: "models" });
    const models = () => ctx.layer.models;
    const render = () => {
      fill(wrap, ...Object.entries(models()).map(([alias, model]) => {
        const json = h("textarea", { rows: 8, spellcheck: "false", value: JSON.stringify(model, null, 2), class: "mono",
          onchange(e) {
            try { const parsed = JSON.parse(e.target.value); if (!isObj(parsed)) throw new Error("必须是对象"); models()[alias] = parsed; json.classList.remove("bad"); render(); touch(); }
            catch (error) { json.classList.add("bad"); showStatus(`模型 ${alias} 的 JSON 无效：${error.message}`, "error"); }
          } });
        const sync = () => { json.value = JSON.stringify(models()[alias], null, 2); touch(); };
        const num = (path, label) => h("label", { class: "inline" }, label, h("input", { type: "number", min: "0", step: "1", value: getPath(model, path) ?? "",
          oninput: (e) => { setPath(models()[alias], path, numberOf(e.target)); sync(); } }));
        return h("div", { class: "model" },
          h("div", { class: "row" },
            h("label", { class: "inline grow" }, "别名", h("input", { type: "text", value: alias, spellcheck: "false", onchange(e) {
              const to = e.target.value.trim();
              if (!to || (to !== alias && Object.hasOwn(models(), to))) { e.target.value = alias; return showStatus(!to ? "别名不能为空" : `别名 ${to} 已存在`, "error"); }
              renameKey(models(), alias, to); render(); touch(); } })),
            h("label", { class: "inline grow" }, "上游模型 ID", h("input", { type: "text", value: model.id ?? "", placeholder: alias, spellcheck: "false", oninput: (e) => { setPath(models()[alias], ["id"], textOf(e.target)); sync(); } })),
            h("button", { type: "button", class: "icon", title: "移除模型", onclick() { delete models()[alias]; render(); touch(); } }, "✕")),
          h("div", { class: "row" },
            h("label", { class: "inline grow" }, "显示名称", h("input", { type: "text", value: model.name ?? "", placeholder: alias, oninput: (e) => { setPath(models()[alias], ["name"], textOf(e.target)); sync(); } })),
            num(["limit", "context"], "上下文上限"), num(["limit", "output"], "输出上限")),
          h("div", { class: "row checks" }, ...[["tool_call", "工具调用"], ["reasoning", "推理"], ["attachment", "附件"], ["temperature", "temperature"]].map(([k, label]) =>
            h("label", { class: "check" }, h("input", { type: "checkbox", checked: model[k] === true, onchange(e) { setPath(models()[alias], [k], e.target.checked ? true : undefined); sync(); } }), label))),
          h("details", {}, h("summary", {}, "完整 JSON（cost、options、headers、variants、modalities 等）"), json));
      }),
      h("button", { type: "button", class: "ghost", onclick() {
        let id = "model", i = 2; while (Object.hasOwn(models(), id)) id = `model-${i++}`;
        models()[id] = { name: id }; render(); touch(); } }, "添加模型"));
    };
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
      { type: "bool", path: ["enabled"], label: "启用", def: true, hint: "关闭只会停止注册，不删除账号或历史。" },
      { type: "text", path: ["name"], label: "显示名称", hint: "省略时使用供应商 ID。" },
      { type: "select", path: ["protocol"], label: "上游协议", options: ["responses", "chat", "anthropic"], def: "responses", rerender: true, hint: "responses → /responses；chat → /chat/completions；anthropic → /messages。" },
      { type: "text", path: ["icon"], label: "图标 URL / 路径", hint: "省略时从 baseURL/favicon.ico 自动推断。" },
      { type: "templates", path: ["templates"], label: "引用模板", wide: true, hint: "按顺序依次覆盖全局设置，供应商自身配置优先级最高。" },
    ] });
    if (provider) out.push({ title: "连接", fields: [
      { type: "urls", path: ["baseURL"], label: "Base URL", wide: true, addLabel: "添加备用地址", placeholder: "https://example.com/v1", hint: "API 根地址，不带 /responses 等后缀。多个地址按顺序故障转移，必须可互换。" },
      { type: "keys", path: ["key"], label: "密钥", wide: true, secret: true, addLabel: "添加备用密钥", placeholder: "sk-…", hint: "多个密钥按顺序轮换；同一个 key 会先尝试完所有地址。" },
      { type: "headers", path: ["headers"], label: "固定请求头", wide: true, hint: "不要放 Authorization，认证始终来自密钥。" },
      B(["http1Only"], "强制 HTTP/1.1", "仅对本供应商的上游请求生效。", { def: false }),
      B(["rejectUnauthorized"], "校验 HTTPS 证书", "关闭后跳过证书校验，仅用于自签名证书的开发环境。", { def: true }),
      { type: "int", path: ["timeoutMs"], label: "单事件静默超时（ms）", min: 0, def: 120000, hint: "0 为不限。" },
    ] });
    if (provider) out.push({ title: "模型", fields: [{ type: "models", path: ["models"], label: "模型列表", wide: true, noReset: false }] });
    out.push({ title: "压缩策略", fields: [
      { type: "int", path: ["maxMessages"], label: "消息数上限", min: 0, max: 100000, def: "0（不压缩）", hint: "有效消息数严格超过该值才压缩；0 或留空表示不压缩，直接转发历史。" },
      { type: "ratio", path: ["compactionTargetRatio"], label: "压缩目标比例", min: 0, max: 1, def: 0.5, hint: "压缩后尽量保留 maxMessages 的此比例，范围 (0, 1]。" },
      { type: "ratio", path: ["maxRetainedRatio"], label: "强制压缩阈值", min: 0, max: 1, hint: "安全切分超过此比例时允许强制压缩整个历史；留空则禁用。" },
      B(["enablePack"], "启用 pack（最后一级）", "关闭后只尝试原生压缩与摘要，全部失败返回 422。", { def: true }),
      B(["compactionNotice"], "压缩后输出提示", "压缩成功后先输出 assistant 提示再继续回复。", { def: false }),
      { type: "int", path: ["maxRequests"], label: "session ID 轮换（请求数）", min: 0, max: 100000, def: "0（永不轮换）", hint: "每成功推理这么多次后尝试更换 session ID，与压缩独立。" },
      { type: "prompt", path: ["contextWindowPrompt"], label: "节约上下文提示词", wide: true, hint: "仅在 maxMessages > 0 时注入系统提示，不占消息预算也不写入历史。" },
    ] });
    out.push({ title: "摘要", fields: [
      B(["summary", "enabled"], "启用摘要阶段", "关闭则跳过摘要。", { def: true }),
      { type: "providerRef", path: ["summary", "provider"], label: "摘要服务", hint: "默认沿用当前供应商；也可引用另一个已启用的供应商。" },
      { type: "text", path: ["summary", "model"], label: "摘要模型", hint: "可填别名或实际 ID；引用的供应商未配置 models 时必填。" },
      { type: "int", path: ["summary", "timeoutMs"], label: "摘要超时（ms）", min: 0, def: 25000 },
      { type: "int", path: ["summary", "maxTokens"], label: "摘要输出 token 上限", min: 0, def: 2048, hint: "0 为不发送上限，由上游决定。" },
      { type: "int", path: ["summary", "maxInputChars"], label: "摘要输入字符上限", min: 0, def: 200000, hint: "0 为不限。" },
      { type: "textarea", path: ["summary", "prompt"], label: "摘要提示词", wide: true, rows: 4, hint: "原样替换默认系统摘要提示词；留空使用默认值。" },
    ] });
    out.push({ title: "Responses 原生压缩", note: protocol !== undefined && protocol !== "responses" ? "当前协议不是 responses，这些选项不会生效。" : "", fields: [
      B(["responses", "enabled"], "启用原生压缩", "关闭则跳过原生 trigger 和 /responses/compact。", { def: true }),
      { type: "int", path: ["responses", "timeoutMs"], label: "单次尝试超时（ms）", min: 0, def: 25000, hint: "0 为不限。" },
      { type: "int", path: ["responses", "maxInputChars"], label: "历史前缀字符上限", min: 0, def: 2000000, hint: "0 为不限。" },
    ] });
    out.push({ title: "能力", fields: [
      B(["enableSearch"], "通用搜索", "responses 与 anthropic 支持；向 Magpie 注册 searches 能力。", { def: false, disabled: protocol === "chat" }),
      B(["enableAlphaSearch"], "Alpha 搜索", "仅 responses；宿主目前不一定转发 /alpha/search，详见 README。", { def: false, disabled: responsesOnly() }),
      B(["enableWebSocket"], "WebSocket 传输", "仅 responses；声明本供应商支持 WebSocket 传输。", { def: false, disabled: responsesOnly() }),
    ] });
    out.push({ title: "诊断与存储", fields: [
      B(["diagnostics"], "诊断日志", "记录输入项结构与压缩结果到 stateDir/diagnostics.jsonl，不含正文或凭据。", { def: false }),
      { type: "text", path: ["stateDir"], label: "状态目录", wide: true, hint: "持久状态含对话内容，请为每个供应商使用独立目录；留空使用默认位置。" },
    ] });
    return out;
  }

  function renderField(ctx, def) {
    switch (def.type) {
      case "urls": case "keys": return urlOrKeyField(ctx, def);
      case "headers": return headersField(ctx, def);
      case "prompt": return promptField(ctx, def);
      case "templates": return templatesField(ctx, def);
      case "models": return modelsField(ctx, def);
      default: return simple(ctx, def);
    }
  }

  function renderForm() {
    const { kind, name } = state.sel;
    const layer = layerOf(state.sel);
    const provider = kind === "provider";
    const ctx = { layer, name, set: (path, value) => setPath(layer, path, value), inherited: provider ? mergedFor(state.options, { templates: layer.templates }) : kind === "template" ? {} : {} };
    const protocol = provider ? (layer.protocol ?? ctx.inherited.protocol ?? "responses") : (layer.protocol ?? undefined);
    const title = kind === "global" ? "全局设置" : kind === "template" ? `模板：${name}` : (layer.name || name);
    const intro = kind === "global" ? "所有供应商共用的默认值。供应商或模板中的同名选项优先于此处。不要在这里放 baseURL、密钥、模型、名称或图标。"
      : kind === "template" ? "可复用的配置片段，供应商通过“引用模板”依次叠加。"
      : `供应商 ID：${name}`;
    const identityRow = kind === "global" ? null : h("div", { class: "field wide" },
      h("div", { class: "field-head" }, h("label", {}, kind === "provider" ? "供应商 ID" : "模板名称")),
      h("input", { type: "text", value: name, spellcheck: "false", onchange: (e) => renameEntry(kind, name, e.target.value, e.target) }),
      h("p", { class: "hint" }, kind === "provider" ? "仅限小写字母、数字、下划线或连字符。修改 ID 会使旧 ID 下的会话状态无法恢复。" : "修改名称会同步更新引用它的供应商。"),
      h("span", { class: "error-text", role: "alert" }));
    const actions = kind === "provider" ? [h("button", { type: "button", class: "secondary", onclick: () => duplicateProvider(name) }, "复制"), armed("删除", () => removeEntry(kind, name))]
      : kind === "template" ? [armed("删除", () => removeEntry(kind, name))] : [];
    errorSlots = new Map();
    const defs = sections(kind, protocol).filter((s) => {
      if (kind === "provider") return true;
      return !["基本", "连接", "模型"].includes(s.title);
    });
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
      h("div", { class: "page-head" }, h("div", {}, h("h2", {}, "JSON 源码"), h("p", { class: "intro" }, "直接编辑完整配置。这里只接受严格 JSON（不支持注释）。切换到其他页面或点击“应用”时解析并载入表单。")),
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
      showStatus(`有 ${state.errors.length} 个问题未解决，无法保存：${first.scope === "root" ? "" : first.scope.replace(/^[a-z]+:?/, "") + " · "}${first.field ? first.field + " " : ""}${first.message}`, "error");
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
      showStatus("已保存。配置会在 Magpie 重新加载插件后生效。", "ok");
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
