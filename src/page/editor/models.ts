// 模型字段（Vue）：自动获取 / ID 列表 / 手动声明；手动声明可编辑元数据并从离线 pi catalog 补全。
import { defineComponent, ref, watch, type PropType, type VNode } from "vue";
import { h } from "./vnode.ts";
import { state, chrome, touch, refreshMain, pageFetch, isObj, uniqueName } from "./runtime.ts";
import { TagList, modalityField, KvList } from "./fields.ts";
import { ValueEditor } from "./value-editor.ts";
import type { FormCtx } from "./form.ts";
import { Button } from "./components/ui/button.ts";
import { Input } from "./components/ui/input.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

function loadCatalog(): PiCatalogData {
  const snapshot = globalThis.PiCatalog;
  if (!isObj(snapshot?.data)) throw new Error("离线快照缺失，请运行 node scripts/update-catalog.mjs");
  return snapshot.data;
}

const catalogIds = (catalog: PiCatalogData) => [...new Set(Object.values(catalog).flatMap((models) => (isObj(models) ? Object.keys(models) : [])))].sort();
const KNOWN_FIELDS: Record<string, true> = {
  id: true, name: true, keys: true, tool_call: true, reasoning: true, temperature: true, attachment: true,
  limit: true, modalities: true, cost: true, variants: true, headers: true, options: true,
};

/** 模型 card 的会话内展开状态由 state.open 保存。 */
export const ModelsField = defineComponent({
  name: "ModelsField",
  props: { ctx: { type: Object as PropType<FormCtx>, required: true }, active: Boolean },
  setup(props) {
    const preview = ref<{ loading: boolean; ids: string[]; error?: string }>();
    let requestId = 0;

    const effectiveModels = () => L.mergedFor(state.options, props.ctx.layer).models;

    async function loadPreview(force = false): Promise<void> {
      const ctx = props.ctx;
      if (!props.active || ctx.kind !== "provider" || !ctx.name || effectiveModels() !== undefined || !chrome.revision) {
        preview.value = undefined;
        return;
      }
      const id = ++requestId;
      const previousIds = preview.value?.ids ?? [];
      preview.value = { loading: true, ids: previousIds };
      try {
        const response = await pageFetch("api/provider/models", {
          revision: chrome.revision, providerId: ctx.name, ...(force ? { force: true } : {}),
        });
        let reply: unknown;
        try { reply = await response.json(); } catch { reply = undefined; }
        if (!response.ok) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : "模型获取失败（HTTP " + response.status + "）");
        if (id !== requestId || props.ctx.name !== ctx.name || props.ctx.layer.models !== undefined) return;
        const models = isObj(reply) && isObj(reply.models) ? Object.keys(reply.models).sort((a, b) => a.localeCompare(b)) : [];
        preview.value = { loading: false, ids: models };
        chrome.modelCounts[ctx.name] = models.length;
      } catch (error) {
        if (id !== requestId) return;
        preview.value = { loading: false, ids: previousIds, error: (error as Error).message ?? String(error) };
      }
    }

    watch(() => [props.active, props.ctx.name, chrome.revision, JSON.stringify(effectiveModels())], () => {
      requestId++;
      if (effectiveModels() === undefined) void loadPreview();
      else preview.value = undefined;
    }, { immediate: true });

    function previewView(ctx: FormCtx): VNode | null {
      if (ctx.kind !== "provider" || effectiveModels() !== undefined) return null;
      const current = preview.value;
      const buttonLabel = current?.loading ? "获取中…" : "立即刷新";
      return h("div", { class: "model-preview" },
        h("div", { class: "model-preview-head" },
          h("span", { class: "inline-title" }, "上游模型预览"),
          h(Button, { variant: "outline", size: "sm", title: "忽略 modelCacheHours，立即从上游获取模型列表", disabled: current?.loading, onClick: () => void loadPreview(true) },
            h(Icon, { name: current?.loading ? "loader" : "refresh", class: current?.loading ? "spin" : undefined }), buttonLabel)),
        current?.error ? h("p", { class: "hint warn", role: "alert" }, current.error)
          : current?.loading ? h("p", { class: "hint" }, "正在从上游获取模型列表…")
            : h("p", { class: "hint" }, current ? "已获取 " + current.ids.length + " 个模型。预览使用当前已保存配置，不会写入 models；立即刷新会忽略缓存 TTL。" : "正在准备模型预览…"),
        current && !current.loading && current.ids.length ? h("div", { class: "tag-items model-preview-list" },
          ...current.ids.map(id => h("span", { class: "tag-item", key: id }, h("span", {}, id)))) : null);
    }

    return () => {
      const ctx = props.ctx;
      const value = ctx.layer.models;
      const mode = value === undefined ? "auto" : Array.isArray(value) ? "list" : "object";
      const picker = h(NativeSelect, { "aria-label": "模型配置方式", value: mode, onChange: (e: Event) => {
        const next = (e.target as HTMLSelectElement).value, current = ctx.layer.models;
        if (next === "auto") ctx.set(["models"], undefined);
        else if (next === "list") ctx.set(["models"], isObj(current) ? Object.entries(current).map(([k, v]) => (v as PageObject)?.id ?? k) : []);
        else ctx.set(["models"], Array.isArray(current) ? Object.fromEntries(current.map((id) => [id, { id }])) : {});
        refreshMain(); touch();
      } },
        h("option", { value: "auto" }, "自动获取"),
        h("option", { value: "list" }, "模型 ID 列表"),
        h("option", { value: "object" }, "手动声明"));
      const inheritedModels = ctx.layer.models === undefined && effectiveModels() !== undefined;
      const body = mode === "list"
        ? h(TagList, { items: value, label: "模型 ID", placeholder: "输入模型 ID，支持粘贴多行",
          onChange: (items: string[]) => { ctx.set(["models"], items); touch(); } })
        : mode === "object" ? h(ObjectModels, { ctx }) : h("div", { class: "stack" },
          h("p", { class: "hint" }, inheritedModels ? "当前继承了模板中的模型配置。" : "从上游 /models 获取模型并自动补齐元数据。"), previewView(ctx));
      return h("div", { class: "stack" }, picker, body);
    };
  },
});

const ObjectModels = defineComponent({
  name: "ObjectModels",
  props: { ctx: { type: Object as PropType<FormCtx>, required: true } },
  setup(props) {
    const overwrite = ref(false);
    const note = ref("");
    const noteBad = ref(false);
    const newId = ref("");
    return () => {
      const ctx = props.ctx;
      const models = (): Record<string, PageObject> => ctx.layer.models;
      const say = (message: string, bad = false) => { note.value = message; noteBad.value = bad; };
      const lookup = (catalog: PiCatalogData, alias: string) => {
        const model = models()[alias];
        const cfg = { id: ctx.name, baseURL: L.mergedFor(state.options, ctx.layer).baseURL };
        const source = L.findCatalogModel(catalog, model.id as string ?? alias, cfg) ?? (model.id ? L.findCatalogModel(catalog, alias, cfg) : undefined);
        return source && { meta: L.catalogMetadata(source, alias), provider: source.provider };
      };
      const done = (message: string) => { refreshMain(); touch(); say(message); };
      const run = (button: HTMLButtonElement | undefined, task: () => void) => {
        const label = button?.textContent ?? "";
        if (button) { button.disabled = true; button.textContent = "加载中…"; }
        try { task(); } catch (error) { say(`读取 catalog 失败：${(error as Error).message ?? error}`, true); } finally {
          if (button) { button.disabled = false; button.textContent = label; }
        }
      };
      const sync = () => { touch(); };

      function modelCard(alias: string, model: PageObject): VNode {
        const cur = () => models()[alias];
        const text = (label: string, path: string[], placeholder: string) => h("label", { class: "inline grow" }, label,
          h(Input, { type: "text", value: L.getPath(model, path) ?? "", placeholder, spellcheck: "false", onInput: (e: Event) => { L.setPath(cur(), path, (e.target as HTMLInputElement).value || undefined); sync(); } }));
        const num = (label: string, path: string[], step = "1") => h("label", { class: "inline" }, label,
          h(Input, { type: "number", min: "0", step, value: L.getPath(model, path) ?? "", onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; L.setPath(cur(), path, raw.trim() === "" ? undefined : Number(raw)); sync(); } }));
        const tri = (label: string, key: string, fallback: boolean) => h("label", { class: "inline" }, label,
          h(NativeSelect, { value: model[key] === undefined ? "" : String(model[key]), onChange: (e: Event) => { const v = (e.target as HTMLSelectElement).value; L.setPath(cur(), [key], v === "" ? undefined : v === "true"); sync(); } },
            h("option", { value: "" }, `默认（${fallback ? "是" : "否"}）`),
            h("option", { value: "true" }, "是"),
            h("option", { value: "false" }, "否")));
        const chips = (label: string, known: string[], current: string[], toggle: (value: string, on: boolean) => void) => {
          const shown = [...known, ...current.filter((value) => !known.includes(value))];
          return h("fieldset", { class: "chips" }, h("legend", {}, label),
            shown.map((value) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: current.includes(value), onChange: (e: Event) => { toggle(value, (e.target as HTMLInputElement).checked); sync(); } }), value)));
        };
        const keyConfig = L.mergedFor(state.options, ctx.layer).key ?? L.mergedFor(state.options, ctx.layer).apiKey;
        const keyEntries: (PageObject | string)[] = keyConfig === undefined ? [] : (Array.isArray(keyConfig) ? keyConfig : [keyConfig]);
        const keyIds = keyEntries.map((entry, index) => (entry && typeof entry === "object" ? (entry.id as string ?? `key-${index + 1}`) : `key-${index + 1}`));
        const selectedKeys = L.asList(model.keys).map(String);
        const keySelection = keyIds.length ? chips("可用 key / pool（留空表示全部）", keyIds, selectedKeys, (keyId, on) => {
          const selected = L.asList(cur().keys).map(String).filter((value) => value !== keyId);
          if (on) selected.push(keyId);
          L.setPath(cur(), ["keys"], selected.length ? selected : undefined);
        }) : null;
        const modality = (kind: "input" | "output") => {
          const path = ["modalities", kind];
          return modalityField(alias, kind, L.asList<string>(L.getPath(model, path)), (items) => {
            L.setPath(cur(), path, items.length ? items : undefined);
            sync();
          });
        };
        const variants = h("div", { class: "stack" },
          h("span", { class: "inline-title" }, "推理档位（variants）"),
          h(ValueEditor, { variants: true, read: () => (cur().variants as PageObject) ?? {}, write: (value: PageObject[string]) => { cur().variants = value; sync(); }, label: `${alias} variants` }));
        const headers = h(KvList, { entries: isObj(cur().headers) ? Object.entries(cur().headers as PageObject) as [string, unknown][] : [], addLabel: "添加请求头", onChange: (entries: [string, unknown][]) => { L.setPath(cur(), ["headers"], entries.length ? Object.fromEntries(entries) : undefined); sync(); } });
        const options = h(ValueEditor, { read: () => (cur().options as PageObject) ?? {}, write: (value: PageObject[string]) => { cur().options = value; sync(); }, label: `${alias} options` });
        const extraFields = h(ValueEditor, { read: () => Object.fromEntries(Object.entries(cur()).filter(([key]) => !Object.hasOwn(KNOWN_FIELDS, key))), write: (value: PageObject[string]) => {
          if (Object.keys(value).some((key) => Object.hasOwn(KNOWN_FIELDS, key))) { chrome.statusText = "此名称已有专用表单，请在对应字段编辑。"; chrome.statusClass = "error"; return; }
          for (const key of Object.keys(cur())) if (!Object.hasOwn(KNOWN_FIELDS, key)) delete cur()[key];
          models()[alias] = { ...cur(), ...(value as PageObject) }; sync();
        }, label: `${alias} 其他元数据` });
        const label = h("label", { class: "inline grow" }, "别名", h(Input, { type: "text", value: alias, spellcheck: "false", onChange: (e: Event) => {
          const to = (e.target as HTMLInputElement).value.trim();
          if (!to || (to !== alias && Object.hasOwn(models(), to))) { (e.target as HTMLInputElement).value = alias; chrome.statusText = !to ? "别名不能为空" : `别名 ${to} 已存在`; chrome.statusClass = "error"; return; }
          if (to !== alias) { L.renameKey(models(), alias, to); refreshMain(); touch(); }
        } }));
        const openKey = `model:${ctx.kind}:${ctx.name ?? ""}:${alias}`;
        return h("details", { class: "model collapsible", open: state.open.has(openKey) ? state.open.get(openKey) : false, onToggle: (e: Event) => { state.open.set(openKey, (e.target as HTMLDetailsElement).open); } },
          h("summary", { class: "model-summary row" }, h("span", { class: "model-summary-title" }, alias)),
          h("div", { class: "stack model-content" },
            label,
            text("上游模型 ID", ["id"], alias), text("显示名称", ["name"], alias),
            keySelection,
            h("div", { class: "model-grid" }, tri("工具调用", "tool_call", true), tri("推理", "reasoning", false), tri("temperature", "temperature", true), tri("附件", "attachment", false)),
            h("div", { class: "model-grid" }, num("上下文上限（token）", ["limit", "context"]), num("输出上限（token）", ["limit", "output"])),
            h("div", { class: "model-grid wide-chips" }, modality("input"), modality("output")),
            h("div", { class: "model-grid" }, num("输入价格", ["cost", "input"], "any"), num("输出价格", ["cost", "output"], "any"), num("缓存读取价格", ["cost", "cache", "read"], "any"), num("缓存写入价格", ["cost", "cache", "write"], "any")),
            h("p", { class: "hint" }, "价格为每百万 token 的美元数。"),
            variants,
            h("div", { class: "stack" }, h("span", { class: "inline-title" }, "请求头（headers）"), h("p", { class: "hint" }, "仅由服务发送给上游，不交给 Magpie。"), headers),
            h("div", { class: "stack" }, h("span", { class: "inline-title" }, "选项（options）"), h("p", { class: "hint warn" }, "对 Magpie 可见，密钥请填账号或请求头。"), options),
            h("details", {}, h("summary", {}, "其他元数据"), extraFields),
            h("div", { class: "row model-actions" },
              h(Button, { variant: "outline", size: "sm", onClick: (e: MouseEvent) => run(e.currentTarget as HTMLButtonElement, () => {
                const found = lookup(loadCatalog(), alias);
                if (!found) { say(`catalog 中没有 ${cur().id ?? alias}，可尝试“供应商/模型 ID”。`, true); return; }
                const count = L.fillModel(cur(), found.meta, overwrite.value);
                done(count ? `已补全 ${alias} 的 ${count} 项（${found.provider}）。` : `${alias} 没有可补全的字段。`);
              }) }, "补全"))));
      }

      // 删除按钮放在 summary 外的兄弟节点上，避免点击删除时触发折叠。
      const removeCard = (alias: string) => h("div", { class: "model-remove" }, h(Button, { variant: "ghost", size: "icon-sm", class: "ghost-icon", title: "移除模型", "aria-label": `移除模型 ${alias}`, onClick: () => { delete models()[alias]; refreshMain(); touch(); } }, h(Icon, { name: "trash" })));
      return h("div", { class: "models" },
        h("p", { class: noteBad.value ? "hint warn" : "hint", role: "status" }, note.value),
        h("div", { class: "model-toolbar" },
          h(Button, { variant: "outline", size: "sm", onClick: (e: MouseEvent) => run(e.currentTarget as HTMLButtonElement, () => {
            const catalog = loadCatalog(), aliases = Object.keys(models()), missing: string[] = [];
            let changed = 0, matched = 0;
            for (const alias of aliases) {
              const found = lookup(catalog, alias);
              if (!found) { missing.push(alias); continue; }
              matched++; changed += L.fillModel(models()[alias], found.meta, overwrite.value);
            }
            done(`已补全 ${matched}/${aliases.length} 个模型（${changed} 项）${missing.length ? `，未找到：${missing.join("、")}` : ""}。`);
          }) }, "补全全部"),
          h("label", { class: "check" }, h("input", { type: "checkbox", checked: overwrite.value, onChange: (e: Event) => { overwrite.value = (e.target as HTMLInputElement).checked; } }), "覆盖已有值"),
          h("span", { class: "hint grow" }, `默认只补空白字段，数据为 pi catalog ${globalThis.PiCatalog?.generatedAt ?? ""} 快照。`)),
        ...Object.entries(models()).map(([alias, model]) => h("div", { class: "model-cell" }, modelCard(alias, model), removeCard(alias))),
        h("div", { class: "model-toolbar add" },
          h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { const id = uniqueName("model", models()); models()[id] = { name: id }; refreshMain(); touch(); } }, "添加模型"),
          h(Input, { type: "text", placeholder: "catalog 模型 ID，如 gpt-5", spellcheck: "false", "aria-label": "catalog 模型 ID", value: newId.value, onInput: (e: Event) => { newId.value = (e.target as HTMLInputElement).value; } }),
          h(Button, { variant: "outline", size: "sm", onClick: (e: MouseEvent) => run(e.currentTarget as HTMLButtonElement, () => {
            const id = newId.value.trim();
            if (!id) { say("请先输入模型 ID", true); return; }
            const catalog = loadCatalog(), alias = uniqueName(id, models());
            models()[alias] = alias === id ? {} : { id };
            const found = lookup(catalog, alias);
            if (found) L.fillModel(models()[alias], found.meta, false);
            else models()[alias].name = alias;
            newId.value = "";
            done(found ? `已添加 ${alias}（${found.provider}）。` : `已添加 ${alias}，catalog 中无此模型。`);
          }) }, "添加并补全")));
    };
  },
});

export { catalogIds };
