// 默认模板/模板/供应商表单：按 sections 渲染分区卡片、字段与错误。
import { defineComponent, h as vueH, onMounted, onUnmounted, ref, type PropType, type VNode } from "vue";
import { h } from "./vnode.ts";
import { buildSections, type SectionField } from "./sections.ts";
import { state, touch, refreshMain, layerOf, errorsFor, scopeOf, isObj, renameEntry, duplicateProvider, removeEntry, type FormSelection } from "./runtime.ts";
import { FieldFrame, SecretInput, TagList, ListEditor, KvList, CronEditor, resetField } from "./fields.ts";
import { CredentialBinding, BalanceBinding, KeyConfigField, CheckinAction } from "./accounts.ts";
import { ModelsField } from "./models.ts";
import { BalanceField } from "./balance.ts";
import { CheckinField } from "./checkin.ts";
import ProviderCapabilities from "./capabilities.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import { Input } from "./components/ui/input.ts";
import { Textarea } from "./components/ui/textarea.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import { PageHead } from "./components/page-shell.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

export interface FormCtx {
  kind: "defaultTemplate" | "template" | "provider";
  name?: string;
  layer: PageObject;
  inherited: PageObject;
  set(path: string[], value: unknown): void;
}

function errorForField(scopeErrors: { field: string; message: string }[], path: string[]): string | undefined {
  const key = path.join(".");
  const found = scopeErrors.filter((e) => e.field === key || e.field.startsWith(`${key}.`));
  return found.length ? found.map((e) => e.message).join("；") : undefined;
}

const MethodDropdown = defineComponent({
  setup(_, { slots }) {
    const root = ref<HTMLDivElement>();
    const open = ref(false);
    function closeOutside(event: Event) {
      if (!root.value?.contains(event.target as Node)) open.value = false;
    }
    onMounted(() => document.addEventListener("pointerdown", closeOutside));
    onUnmounted(() => document.removeEventListener("pointerdown", closeOutside));
    return () => h("div", {
      ref: root, class: "method-dropdown",
      onFocusout: (event: FocusEvent) => {
        if (event.relatedTarget && !root.value?.contains(event.relatedTarget as Node)) open.value = false;
      },
      onKeydown: (event: KeyboardEvent) => {
        if (open.value && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          open.value = false;
          root.value?.querySelector("button")?.focus();
        }
      },
    }, h("button", { type: "button", class: "ui-select", "aria-label": "消息超限后", "aria-expanded": open.value,
      onClick: () => { open.value = !open.value; } }, slots.title?.()),
    open.value ? h("div", { class: "method-options", role: "group", "aria-label": "压缩方式" }, slots.default?.()) : null);
  },
});

function BasicControl(ctx: FormCtx, def: SectionField): VNode | null {
  const value = L.getPath(ctx.layer, def.path);
  const inheritedRaw = L.getPath(ctx.inherited, def.path);
  const effectiveInherited = inheritedRaw === undefined ? def.def : inheritedRaw;
  const inheritedScope = ctx.kind !== "defaultTemplate";
  const shown = (v: unknown) => (v === undefined ? "未设置" : typeof v === "object" ? "已配置" : String(v));
  const inheritLabel = (v: unknown) => (inheritedScope ? `继承（${shown(v)}）` : `默认（${shown(v)}）`);
  const placeholder = def.placeholder ?? (effectiveInherited === undefined || typeof effectiveInherited === "object"
    ? inheritLabel(effectiveInherited) : (inheritedScope ? "继承：" : "默认：") + String(effectiveInherited));
  const commit = (v: unknown) => { ctx.set(def.path, v); if (def.rerender) refreshMain(); touch(); };
  switch (def.type) {
    case "secret": return h(SecretInput, { label: def.label, modelValue: value, placeholder, onInput: (raw: string) => commit(raw || undefined) });
    case "text": return h(Input, { type: "text", "aria-label": def.label, value: value ?? "", placeholder, spellcheck: "false", onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; commit(raw === "" ? undefined : raw); } });
    case "textarea": return h(Textarea, { "aria-label": def.label, rows: def.rows ?? 4, placeholder, spellcheck: "false", value: value ?? "", onInput: (e: Event) => { const raw = (e.target as HTMLTextAreaElement).value; commit(raw === "" ? undefined : raw); } });
    case "int": case "ratio": return h(Input, { type: "number", "aria-label": def.label, value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1",
      onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; commit(raw.trim() === "" ? undefined : Number(raw)); } });
    case "intRange": {
      const inheritedRange = Array.isArray(effectiveInherited) ? effectiveInherited : undefined;
      const lower = Array.isArray(value) ? value[0] : value;
      const upper = Array.isArray(value) ? value[1] : undefined;
      const lowerVal = typeof lower === "number" && Number.isNaN(lower) ? "" : (lower ?? "");
      const upperVal = typeof upper === "number" && Number.isNaN(upper) ? "" : (upper ?? "");
      const lowerPh = inheritedRange ? `${inheritedScope ? "继承：" : "默认："}${inheritedRange[0]}` : placeholder;
      const upperPh = inheritedRange ? `${inheritedScope ? "继承：" : "默认："}${inheritedRange[1]}` : "可选最大值（随机）";
      return h("div", { class: "row" },
        h(Input, {
          type: "number", "aria-label": def.label, value: lowerVal, placeholder: lowerPh, min: def.min, max: def.max, step: "1",
          onInput: (e: Event) => {
            const raw = (e.target as HTMLInputElement).value.trim();
            if (upper !== undefined) commit([raw === "" ? Number.NaN : Number(raw), upper]);
            else commit(raw === "" ? undefined : Number(raw));
          },
        }),
        h("span", { class: "inline-label" }, "–"),
        h(Input, {
          type: "number", "aria-label": `${def.label}最大值`, value: upperVal, placeholder: upperPh, min: 1, max: def.max, step: "1",
          onInput: (e: Event) => {
            const raw = (e.target as HTMLInputElement).value.trim();
            if (raw === "") commit(lower === undefined || (typeof lower === "number" && Number.isNaN(lower)) ? undefined : lower);
            else commit([lower === undefined ? Number.NaN : lower, Number(raw)]);
          },
        }));
    }
    case "cron": return h(CronEditor, { value: value as string | undefined, inherit: String(effectiveInherited ?? ""), placeholder, commit: (v?: string) => { ctx.set(def.path, v); touch(); } });
    case "bool": {
      const current = value === undefined ? "" : String(value);
      const labels = def.labels ?? { true: "开启", false: "关闭" };
      const base = inheritLabel(labels[String(effectiveInherited)]);
      return h(NativeSelect, { "aria-label": def.label, value: current, disabled: def.disabled, onChange: (e: Event) => { const next = (e.target as HTMLSelectElement).value; commit(next === "" ? undefined : next === "true"); } },
        h("option", { value: "" }, base), h("option", { value: "true" }, labels.true), h("option", { value: "false" }, labels.false));
    }
    case "select": return h(NativeSelect, { "aria-label": def.label, value: value === undefined ? "" : String(value), onChange: (e: Event) => { const next = (e.target as HTMLSelectElement).value; commit(next === "" ? undefined : next); } },
      h("option", { value: "" }, inheritLabel(def.labels?.[String(effectiveInherited)] ?? effectiveInherited)),
      (def.options ?? []).map((o) => h("option", { value: o }, def.labels?.[o] ?? o)));
    case "methods": {
      const { options = [], selected = [], labels = {} } = def;
      const title = selected.map(id => labels[id]).join("、") || "关闭";
      return vueH(MethodDropdown, {}, {
        title: () => value === undefined ? inheritLabel(title) : title,
        default: () => options.map(id => h("label", { class: "check", key: id },
          h("input", { type: "checkbox", "aria-label": labels[id], checked: selected.includes(id),
            onChange: (event: Event) => {
              const checked = (event.target as HTMLInputElement).checked;
              const next = options.filter(key => key === id ? checked : selected.includes(key));
              commit(next.length > 1 ? next : next[0] ?? "off");
            } }), id === "responses" ? "原生压缩（仅 Responses）" : id === "pack" ? "本地打包（pack）" : labels[id])),
      });
    }
    case "events": {
      const labels: Record<string, string> = { compaction: "压缩后", sessionRotation: "session ID 轮换后", both: "压缩后或 session ID 轮换后" };
      const choice = (events: unknown) => Array.isArray(events) ? (events.length === 2 ? "both" : events[0]) : "";
      return h(NativeSelect, { "aria-label": def.label, value: choice(value), onChange: (e: Event) => {
        const next = (e.target as HTMLSelectElement).value;
        commit(next === "" ? undefined : next === "both" ? ["compaction", "sessionRotation"] : [next]);
      } },
        h("option", { value: "" }, inheritLabel(labels[choice(inheritedRaw) || "compaction"])),
        Object.entries(labels).map(([id, label]) => h("option", { value: id }, label)));
    }
    case "balance": return h(BalanceField, { ctx, label: def.label });
    case "providerRef": {
      const providers = isObj(state.options.providers) ? state.options.providers : {};
      const ids = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled !== false).map(([id]) => id);
      const stale = value !== undefined && !ids.includes(value as string);
      const own = inheritedScope ? `继承（${effectiveInherited ?? "当前供应商本身"}）` : "默认（当前供应商本身）";
      return h(NativeSelect, { "aria-label": def.label, value: value === undefined ? "" : String(value), onChange: (e: Event) => commit((e.target as HTMLSelectElement).value || undefined) },
        h("option", { value: "" }, own),
        stale ? h("option", { value: value as string }, `${value}（不可用）`) : null,
        ids.map((id) => h("option", { value: id }, id)));
    }
    case "summaryModel": {
      const id = ctx.layer.summary?.provider ?? ctx.inherited.summary?.provider ?? (ctx.kind === "provider" ? ctx.name : undefined);
      const target = id && state.options.providers?.[id];
      const models = target && L.mergedFor(state.options, target).models;
      const aliases = Array.isArray(models) ? models : isObj(models) ? Object.keys(models) : [];
      return h("div", {},
        h(Input, { "aria-label": def.label, list: "summary-models", value: value ?? "", placeholder, spellcheck: "false",
          onInput: (e: Event) => commit((e.target as HTMLInputElement).value || undefined) }),
        h("datalist", { id: "summary-models" }, aliases.map((alias) => h("option", { value: alias }, models[alias]?.id ?? alias))));
    }
    default: return null;
  }
}

export default defineComponent({
  name: "FormView",
  props: {
    selection: { type: Object as PropType<FormSelection>, required: true },
  },
  setup(props) {
    const armed = ref("");
    let initialTab: string | undefined;

    function arm(key: string) {
      if (armed.value === key) { armed.value = ""; return true; }
      armed.value = key;
      setTimeout(() => { if (armed.value === key) armed.value = ""; }, 3000);
      return false;
    }

    function renderField(ctx: FormCtx, def: SectionField, scopeErrors: { field: string; message: string }[], active = false): VNode {
      const error = errorForField(scopeErrors, def.path);
      const value = L.getPath(ctx.layer, def.path);
      const own = def.own ?? value !== undefined;
      const reset = own && !def.noReset ? () => resetField(ctx.set, def.path) : undefined;
      const frame = (control: VNode, override?: { label?: string; hint?: string; noReset?: boolean }): VNode => FieldFrame(
        { label: override?.label ?? def.label, wide: def.wide, disabled: def.disabled, hint: override?.hint ?? def.hint, own, noReset: override?.noReset ?? def.noReset, error, reset },
        [control]);
      switch (def.type) {
        case "gateway": {
          const inherited = L.getPath(ctx.inherited, def.path);
          const permissive = (value?.mode ?? inherited?.mode) === "permissive";
          const fields = [...def.path, "fields"];
          return frame(h("div", { class: "stack" },
            BasicControl(ctx, {
              type: "select", path: [...def.path, "mode"], label: def.label, def: "whitelist",
              options: ["whitelist", "blacklist", "permissive"], labels: { whitelist: "白名单", blacklist: "黑名单", permissive: "宽松" },
            }),
            !permissive || error ? h(TagList, {
              label: def.label + "字段", items: L.asList<string>(value?.fields ?? inherited?.fields),
              onChange: (items: string[]) => { ctx.set(fields, items); touch(); },
            }) : null,
            !permissive && value?.fields !== undefined ? h(Button, {
              size: "xs", variant: "ghost", onClick: () => resetField(ctx.set, fields),
            }, "恢复名单") : null),
            { hint: permissive ? "宽松模式下名单不生效。" : value?.fields !== undefined
              ? "使用自定义名单，清空可覆盖继承值。" : inherited?.fields?.length ? "正在使用继承名单。" : "可批量粘贴，用逗号或换行分隔。" });
        }
        case "urls": {
          const list = L.asList<string>(value).map(String);
          const write = (items: string[]) => { ctx.set(def.path, items.length === 0 || (items.length === 1 && items[0] === "") ? undefined : items.length === 1 ? items[0] : items); touch(); };
          return frame(h(ListEditor, { items: list, addLabel: def.addLabel ?? "添加备用地址", placeholder: def.placeholder, ariaLabel: def.label, onChange: write }));
        }
        case "headers": {
          const entries = isObj(value) ? Object.entries(value) as [string, unknown][] : [];
          const write = (next: [string, unknown][]) => ctx.set(def.path, next.length ? Object.fromEntries(next) : undefined);
          return frame(h(KvList, { entries, addLabel: "添加请求头", onChange: write }));
        }
        case "prompt": return frame(h(PromptField, { ctx, def }));
        case "templates": return frame(h(TemplatesField, { ctx, def }));
        case "keyConfig": return frame(h(KeyConfigField, { ctx }), { noReset: def.noReset });
        case "models": return frame(h(ModelsField, { ctx, active }));
        case "checkin": return h(CheckinField, { ctx, def, error: errorForField(scopeErrors, def.path) });
        default: return frame(BasicControl(ctx, def) ?? h("span"));
      }
    }

    return () => {
      const sel = props.selection;
      const layer = layerOf(sel);
      if (!layer) return h("p", { class: "hint" }, "未找到配置项。");
      const kind = sel.kind;
      const name = "name" in sel ? sel.name : undefined;
      const provider = kind === "provider";
      const ctx: FormCtx = {
        kind, name, layer,
        inherited: provider ? L.mergedFor(state.options, { templates: layer.templates }) : kind === "template" ? L.mergedFor(state.options, {}) : {},
        set: (path, value) => L.setPath(layer, path, value),
      };
      const config = { ...ctx.inherited, ...layer };
      const protocols = L.providerProtocols(config);
      const title = kind === "defaultTemplate" ? "默认模板" : kind === "template" ? `模板：${name}` : String(layer.name || name);
      const intro = kind === "defaultTemplate" ? "所有供应商共用的默认值，上层配置优先。"
        : kind === "template" ? "可复用的配置片段，由供应商引用。" : layer.name && layer.name !== name ? `供应商 ID：${name}` : "";
      const scope = scopeOf(sel);
      const scopeErrors = errorsFor(scope);
      const sections = buildSections(provider, protocols, {
        ...config, summary: { ...ctx.inherited.summary, ...layer.summary },
        responses: { ...ctx.inherited.responses, ...layer.responses },
        proxy: { ...ctx.inherited.proxy, ...layer.proxy },
      });
      const ids = sections.map((_, i) => `sec-${i}`);
      const sectionErrors = sections.map((section) => scopeErrors.filter((e) =>
        section.groups.some((group) => group.fields.some((f) => {
          const key = f.path.join(".");
          return e.field === key || e.field.startsWith(key + ".");
        }))));
      const firstErrorTitle = sections[sectionErrors.findIndex((errors) => errors.length)]?.title;
      function rename(to: string): boolean {
        if (!name || to.trim() === name) return true;
        return renameEntry(kind === "provider" ? "provider" : "template", name, to) !== false;
      }

      const identityField = kind === "defaultTemplate" ? null : FieldFrame({
        label: kind === "provider" ? "供应商 ID" : "模板名称", wide: !provider,
        hint: kind === "provider" ? "小写字母、数字、_ 或 -；修改后旧会话状态将无法恢复。" : "重命名会同步更新引用。",
      }, [
        h(Input, {
          type: "text", "aria-label": provider ? "供应商 ID" : "模板名称", value: name, spellcheck: "false",
          onChange: (e: Event) => { const input = e.target as HTMLInputElement; if (!rename(input.value)) input.value = name ?? ""; },
        }),
      ]);

      const removeKey = `${kind}:${name ?? ""}`;
      const deleteButton = h(Button, {
        variant: armed.value === removeKey ? "destructive" : "outline", size: "sm", class: "delete-button",
        "data-armed": armed.value === removeKey ? "1" : undefined,
        onClick: () => { if (arm(removeKey)) removeEntry(kind === "provider" ? "provider" : "template", name!); },
      }, armed.value === removeKey ? "再点一次确认" : "删除");
      const actions = kind === "provider" ? [
        h(Button, { variant: "outline", size: "sm", disabled: Object.keys(state.options.providers!).length >= L.MAX_PROVIDERS, onClick: () => duplicateProvider(name!) }, h(Icon, { name: "copy" }), "复制"),
        deleteButton,
      ] : kind === "template" ? [deleteButton] : [];

      initialTab ??= firstErrorTitle ?? sections[0].title;
      const active = state.activeSection.get(scope) ?? initialTab;
      function activate(index: number) {
        state.activeSection.set(scope, sections[index].title);
        document.getElementById("tab-" + ids[index])?.focus();
      }
      const tabs: VNode[] = [];
      const cards = sections.map((section, index) => {
        const count = sectionErrors[index].length;
        const badge = count ? h(Badge, { variant: "destructive", class: "section-error-count", title: count + " 个问题" }, String(count)) : null;
        const selected = section.title === active;
        const tabId = "tab-" + ids[index];
        tabs.push(h("button", {
          type: "button", role: "tab", id: tabId, key: section.title, tabindex: selected ? 0 : -1,
          autofocus: selected, "aria-selected": selected, "aria-controls": ids[index], onClick: () => activate(index),
          onKeydown: (event: KeyboardEvent) => {
            const count = sections.length;
            const next: Record<string, number> = {
              ArrowLeft: (index + count - 1) % count, ArrowUp: (index + count - 1) % count,
              ArrowRight: (index + 1) % count, ArrowDown: (index + 1) % count, Home: 0, End: count - 1,
            };
            if (Object.hasOwn(next, event.key)) {
              event.preventDefault();
              activate(next[event.key]);
            }
          },
        }, h(Icon, { name: section.icon }), section.title, badge));
        return h("section", {
          role: "tabpanel", key: section.title, id: ids[index], "aria-labelledby": tabId, hidden: !selected, tabindex: 0,
        },
          index === 0 && !provider && identityField ? h("div", { class: "form-group" }, identityField) : null,
          ...section.groups.map((group, i) => {
            const expanded = group.optional && group.fields.some(({ path }) =>
              L.getPath(layer, path) !== undefined || L.getPath(ctx.inherited, path) !== undefined);
            const identity = provider && index === 0 && i === 0;
            return h(group.optional ? "details" : "div", {
              key: group.title, class: "form-group", open: expanded || undefined,
            },
              h(group.optional ? "summary" : "h3", { class: "group-title" }, group.title),
              group.desc ? h("p", { class: "card-desc" }, group.desc) : null,
              h("div", { class: identity ? "grid basic-grid" : "grid" },
                ...group.fields.map((f) => f.type === "identity" ? identityField : renderField(ctx, f, scopeErrors, selected))));
          }),
          provider && index === 0 ? h(ProviderCapabilities, { key: name, providerId: name! }) : null);
      });

      return h("div", { class: "editor-form" },
        h(PageHead, { title, intro, actions }),
        h("div", { class: "editor-sections" },
          h("div", { role: "tablist", "aria-label": "配置分区" }, tabs),
          ...cards));
    };
  },
});

// ---------- 子字段：提示词、模板、文本框 ----------
const PromptField = defineComponent({
  name: "PromptField",
  props: {
    ctx: { type: Object as PropType<FormCtx>, required: true },
    def: { type: Object as PropType<SectionField>, required: true },
  },
  setup(props) {
    return () => {
      const { ctx, def } = props;
      const current = L.getPath(ctx.layer, def.path);
      const mode = current === undefined ? "" : current === false ? "off" : current === true ? "builtin" : "custom";
      const inherited = L.getPath(ctx.inherited, def.path) ?? false;
      const inheritedMode = inherited === false ? "关闭" : inherited === true ? "内置提示词" : "自定义提示词";
      const commit = (value: boolean | string | undefined) => { ctx.set(def.path, value); touch(); };
      return h("div", { class: "stack" },
        h(NativeSelect, { "aria-label": def.label, value: mode, onChange: (e: Event) => {
          const next = (e.target as HTMLSelectElement).value;
          if (next === "custom") commit(typeof current === "string" ? current : def.customPrefill);
          else commit(next === "" ? undefined : next === "builtin");
        } },
          h("option", { value: "" }, ctx.kind !== "defaultTemplate" ? `继承（${inheritedMode}）` : "默认（关闭）"),
          h("option", { value: "off" }, "关闭"),
          h("option", { value: "builtin" }, "使用内置提示词"),
          h("option", { value: "custom" }, "自定义")),
        mode === "custom" ? h(Textarea, {
          "aria-label": `自定义${def.label}`, rows: 4, spellcheck: "false", value: typeof current === "string" ? current : "",
          onInput: (e: Event) => commit((e.target as HTMLTextAreaElement).value),
        }) : null);
    };
  },
});

const TemplatesField = defineComponent({
  name: "TemplatesField",
  props: { ctx: Object as PropType<FormCtx>, def: Object as PropType<SectionField> },
  setup(props) {
    const names = () => Object.keys(isObj(state.options.templates) ? state.options.templates : {});
    const read = () => L.asList(props.ctx!.layer.templates).map(String);
    const write = (items: string[]) => props.ctx!.set(["templates"], items.length ? items : undefined);
    return () => {
      const chosen = read();
      const free = names().filter((n) => !chosen.includes(n));
      return h("div", { class: "list" },
        ...chosen.map((name, i) => h("div", { class: "row chip" }, h("span", { class: "grow" }, `${i + 1}. ${name}`),
          h(Button, { variant: "ghost", size: "icon-xs", title: "上移", "aria-label": "上移", disabled: i === 0, onClick: () => { const n = read(); [n[i - 1], n[i]] = [n[i], n[i - 1]]; write(n); refreshMain(); touch(); } }, h(Icon, { name: "up" })),
          h(Button, { variant: "ghost", size: "icon-xs", title: "下移", "aria-label": "下移", disabled: i === chosen.length - 1, onClick: () => { const n = read(); [n[i + 1], n[i]] = [n[i], n[i + 1]]; write(n); refreshMain(); touch(); } }, h(Icon, { name: "down" })),
          h(Button, { variant: "ghost", size: "icon-xs", class: "ghost-icon", title: "移除", "aria-label": "移除", onClick: () => { const n = read(); n.splice(i, 1); write(n); refreshMain(); touch(); } }, h(Icon, { name: "close" })))),
        free.length ? h(NativeSelect, { onChange: (e: Event) => { const v = (e.target as HTMLSelectElement).value; if (!v) return; write([...read(), v]); refreshMain(); touch(); } },
          h("option", { value: "" }, chosen.length ? "追加模板…" : "选择模板…"), free.map((n) => h("option", { value: n }, n))) : null,
        !chosen.length && !free.length ? h("p", { class: "hint" }, "暂无模板，可在模板页新建。") : null);
    };
  },
});

export type { SectionField };
export { CredentialBinding, BalanceBinding, CheckinAction };
