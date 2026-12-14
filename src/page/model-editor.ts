type PageEntryKind = "provider" | "template";
type PageFormSelection = { kind: "global"; name?: never } | { kind: PageEntryKind; name: string };
type PageSelection = PageFormSelection | { kind: "json"; name?: never };
interface PageOptions extends PageObject {
  global?: PageObject;
  templates?: Record<string, PageObject>;
  providers?: Record<string, PageObject>;
}
interface PageState {
  options: PageOptions;
  saved: string;
  sel: PageSelection;
  errors: PageError[];
  jsonText: string;
  open: Map<string, boolean>;
}
interface PageContext {
  kind: PageFormSelection["kind"];
  name?: string;
  layer: PageObject;
  inherited: PageObject;
  set(path: string[], value: unknown): void;
}
interface PageField {
  path: string[];
  label: string;
  own?: boolean;
  wide?: boolean;
  disabled?: boolean;
  noReset?: boolean;
  hint?: string;
}
interface PageListField {
  addLabel: string;
  placeholder?: string;
  label?: string;
  ariaLabel?: string;
  secret?: boolean;
}
interface PageDraft {
  checkin?: PageObject;
  checkinCustomType?: string;
  list?: string[];
  object?: Record<string, PageObject>;
}
type PageChild = Node | string | number | false | null | undefined | PageChild[];
type PageListener<T> = (event: Event & { target: T; currentTarget: T }) => void;
type PageAttrs<T> = {
  [key: string]: string | boolean | number | PageListener<T> | undefined;
  [key: `on${string}`]: PageListener<T> | undefined;
};
type PagePair = [string, unknown];
interface ModelEditorDeps extends Pick<PageLogic, "clone" | "mergedFor" | "isObj" | "asList" | "getPath" | "setPath" | "renameKey"> {
  L: PageLogic;
  state: PageState;
  stash: WeakMap<PageObject, PageDraft>;
  h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: PageAttrs<HTMLElementTagNameMap[K]>, ...kids: PageChild[]): HTMLElementTagNameMap[K];
  fill(el: HTMLElement, ...kids: PageChild[]): void;
  touch(): void;
  uniqueName(base: string, taken: object): string;
  listEditor(ctx: PageContext, def: PageListField, data: { read(): string[]; write(items: string[]): void }): HTMLElement;
  field(ctx: PageContext, def: PageField, control: HTMLElement | null): HTMLElement;
  valueEditor(read: () => PageObject, write: (value: PageObject) => void, label: string): HTMLElement;
  kvList(read: () => PagePair[], write: (entries: PagePair[]) => void, addLabel: string): HTMLElement;
  textOf(input: HTMLInputElement | HTMLTextAreaElement): string | undefined;
  numberOf(input: HTMLInputElement): number | undefined;
  showStatus(message: string, kind?: string): void;
}
declare var AutocompactModelEditor: (deps: ModelEditorDeps) => {
  modelsField(ctx: PageContext, def: PageField): HTMLElement;
};

globalThis.AutocompactModelEditor = function(deps) {
  const { L, state, stash, clone, h, fill, touch, uniqueName, listEditor, field, valueEditor, kvList, mergedFor, isObj, asList, getPath, setPath, textOf, numberOf, renameKey, showStatus } = deps;
  // 模型：自动获取 / ID 列表 / 手动声明。
  function modelsField(ctx: PageContext, def: PageField) {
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
        : m === "object" ? objectModels(ctx) : h("p", { class: "hint" }, "从上游 /models 获取模型，并自动补齐元数据。");
      fill(wrap, picker, body);
    };
    render();
    return field(ctx, def, wrap);
  }
  
  // ---------- pi catalog ----------
  // 页面运行在 connect-src 'none' 的沙箱里不能联网，所以读取随包发布的离线快照 catalog.js
  // （由 scripts/update-catalog.mjs 从公开目录生成）。保持 async，调用处无需改动。
  async function loadCatalog(): Promise<PiCatalogData> {
    const snapshot = globalThis.PiCatalog;
    if (!isObj(snapshot?.data)) throw new Error("离线快照缺失，请运行 node scripts/update-catalog.mjs");
    return snapshot.data;
  }
  const catalogIds = (catalog: PiCatalogData) => [...new Set(Object.values(catalog).flatMap((models) => (isObj(models) ? Object.keys(models) : [])))].sort();
  const MODALITIES = { input: ["text", "image", "audio", "video", "pdf"], output: ["text", "image", "audio", "video"] };
  
  // 手动声明模型：覆盖 Magpie 模型元数据的全部字段，并可从 pi catalog 补全。
  function objectModels(ctx: PageContext) {
    const wrap = h("div", { class: "models" });
    const models = (): Record<string, PageObject> => ctx.layer.models;
    const settings = { overwrite: false };
    const note = h("p", { class: "hint", role: "status" });
    const datalist = h("datalist", { id: `catalog-ids-${Math.random().toString(36).slice(2)}` });
  
    const say = (message: string, bad = false) => { note.textContent = message; note.className = bad ? "hint warn" : "hint"; };
    async function run(button: HTMLButtonElement, task: () => Promise<void>) {
      const label = button.textContent;
      button.disabled = true; button.textContent = "加载中…";
      try { await task(); } catch (error) { say(`读取 catalog 失败：${(error as Error).message ?? error}`, true); }
      finally { if (button.isConnected) { button.disabled = false; button.textContent = label; } }
    }
    function lookup(catalog: PiCatalogData, alias: string) {
      const model = models()[alias];
      const cfg = { id: ctx.name, baseURL: mergedFor(state.options, ctx.layer).baseURL };
      const source = L.findCatalogModel(catalog, model.id ?? alias, cfg) ?? (model.id ? L.findCatalogModel(catalog, alias, cfg) : undefined);
      return source && { meta: L.catalogMetadata(source, alias), provider: source.provider };
    }
    const done = (message: string) => { render(); touch(); say(message); };
  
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
            const input = e.currentTarget.previousElementSibling as HTMLInputElement, id = input.value.trim();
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
  
    function modelCard(alias: string, model: PageObject) {
      const cur = () => models()[alias];
      const json = h("textarea", { rows: 10, spellcheck: "false", value: JSON.stringify(model, null, 2), class: "mono", "aria-label": `${alias} 完整 JSON`,
        onchange(e) {
          try { const parsed = JSON.parse(e.target.value); if (!isObj(parsed)) throw new Error("必须是对象"); models()[alias] = parsed; render(); touch(); }
          catch (error) { json.classList.add("bad"); showStatus(`模型 ${alias} 的 JSON 无效：${(error as Error).message}`, "error"); }
        } });
      const sync = () => { json.value = JSON.stringify(cur(), null, 2); json.classList.remove("bad"); touch(); };
      const text = (label: string, path: string[], placeholder: string, className = "grow") => h("label", { class: `inline ${className}` }, label,
        h("input", { type: "text", value: getPath(model, path) ?? "", placeholder, spellcheck: "false", oninput: (e) => { setPath(cur(), path, textOf(e.target)); sync(); } }));
      const num = (label: string, path: string[], step = "1") => h("label", { class: "inline" }, label,
        h("input", { type: "number", min: "0", step, value: getPath(model, path) ?? "", oninput: (e) => { setPath(cur(), path, numberOf(e.target)); sync(); } }));
      const tri = (label: string, key: string, fallback: boolean) => h("label", { class: "inline" }, label,
        h("select", { onchange(e) { setPath(cur(), [key], e.target.value === "" ? undefined : e.target.value === "true"); sync(); } },
          h("option", { value: "", selected: model[key] === undefined }, `默认（${fallback ? "是" : "否"}）`),
          h("option", { value: "true", selected: model[key] === true }, "是"),
          h("option", { value: "false", selected: model[key] === false }, "否")));
      // 勾选集合：已知选项加上配置里已有的其他值，避免未知值被静默丢弃。
      const chips = (label: string, known: string[], current: string[], toggle: (value: string, on: boolean) => void) => {
        const shown = [...known, ...current.filter((value) => !known.includes(value))];
        return h("fieldset", { class: "chips" }, h("legend", {}, label),
          shown.map((value) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: current.includes(value), onchange(e) { toggle(value, e.target.checked); sync(); } }), value)));
      };
      const keyConfig = mergedFor(state.options, ctx.layer).key ?? mergedFor(state.options, ctx.layer).apiKey;
      const keyEntries: (PageObject | string)[] = keyConfig === undefined ? [] : Array.isArray(keyConfig) ? keyConfig : [keyConfig];
      const keyIds = keyEntries.map((entry, index) => entry && typeof entry === "object" ? (entry.id ?? `key-${index + 1}`) : `key-${index + 1}`);
      const selectedKeys = asList(model.keys).map(String);
      const keySelection = keyIds.length ? chips("可用 key / pool（留空表示全部）", keyIds, selectedKeys, (keyId, on) => {
        const selected = asList(cur().keys).map(String).filter((value) => value !== keyId);
        if (on) selected.push(keyId);
        setPath(cur(), ["keys"], selected.length ? selected : undefined);
      }) : null;
      const modality = (kind: keyof typeof MODALITIES, label: string) => {
        const path = ["modalities", kind];
        return chips(label, MODALITIES[kind], asList(getPath(model, path)).map(String), (value, on) => {
          const list = asList(getPath(cur(), path)).map(String).filter((v) => v !== value);
          if (on) list.push(value);
          setPath(cur(), path, list.length ? list : undefined);
        });
      };
      const variants = h("div", { class: "stack" });
      const renderVariants = () => fill(variants,
        h("span", { class: "inline-title" }, "推理档位（variants）"),
        h("select", { "aria-label": `${alias} 添加推理档位`, onchange(e) {
          if (!e.target.value) return;
          cur().variants = { ...cur().variants, [e.target.value]: cur().variants?.[e.target.value] ?? {} };
          renderVariants(); sync();
        } }, h("option", { value: "" }, "添加标准推理档位…"), L.LEVELS.map((level) => h("option", { value: level }, level))),
        valueEditor(() => cur().variants ?? {}, (value) => { cur().variants = value; sync(); }, `${alias} variants`));
      renderVariants();
      const headers = kvList(
        () => (isObj(cur().headers) ? Object.entries(cur().headers) : []),
        (entries) => { setPath(cur(), ["headers"], entries.length ? Object.fromEntries(entries) : undefined); sync(); }, "添加请求头");
      const options = valueEditor(() => cur().options ?? {}, (value) => { cur().options = value; sync(); }, `${alias} options`);
      const knownFields = new Set(["id", "name", "keys", "tool_call", "reasoning", "temperature", "attachment", "limit", "modalities", "cost", "variants", "headers", "options"]);
      const extraFields = valueEditor(() => Object.fromEntries(Object.entries(cur()).filter(([key]) => !knownFields.has(key))), (value) => {
        if (Object.keys(value).some((key) => knownFields.has(key))) { showStatus("此名称已有专用表单，请在对应字段编辑。", "error"); return; }
        for (const key of Object.keys(cur())) if (!knownFields.has(key)) delete cur()[key];
        models()[alias] = { ...cur(), ...value }; sync();
      }, `${alias} 其他元数据`);
  
      return h("div", { class: "model" },
        h("div", { class: "row" },
          h("label", { class: "inline grow" }, "别名", h("input", { type: "text", value: alias, spellcheck: "false", onchange(e) {
            const to = e.target.value.trim();
            if (!to || (to !== alias && Object.hasOwn(models(), to))) { e.target.value = alias; return showStatus(!to ? "别名不能为空" : `别名 ${to} 已存在`, "error"); }
            if (to !== alias) { renameKey(models(), alias, to); render(); touch(); } } })),
          text("上游模型 ID", ["id"], alias),
          h("button", { type: "button", class: "icon", title: "移除模型", onclick() { delete models()[alias]; render(); touch(); } }, "✕")),
        text("显示名称", ["name"], alias),
        keySelection,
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
        h("details", {}, h("summary", {}, "其他元数据"), extraFields),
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
  return { modelsField };
};
