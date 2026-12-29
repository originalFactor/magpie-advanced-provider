// 全局/模板/供应商表单：按 sections 渲染分区卡片、字段与错误。
import { defineComponent, ref, type PropType, type VNode } from "vue";
import { h } from "./vnode.ts";
import { buildSections, type Section, type SectionField } from "./sections.ts";
import { state, touch, refreshMain, layerOf, errorsFor, scopeOf, isObj, cardOpen, setCardOpen, renameEntry, duplicateProvider, removeEntry, type FormSelection } from "./runtime.ts";
import { FieldFrame, ListEditor, KvList, CronEditor, resetField } from "./fields.ts";
import { CredentialBinding, BalanceBinding, KeyConfigField, CheckinAction } from "./accounts.ts";
import { ModelsField } from "./models.ts";
import { CheckinField } from "./checkin.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import { Input } from "./components/ui/input.ts";
import { Textarea } from "./components/ui/textarea.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import { PageHead } from "./components/page-shell.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

export interface FormCtx {
  kind: "global" | "template" | "provider";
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

function BasicControl(ctx: FormCtx, def: SectionField): VNode | null {
  const value = L.getPath(ctx.layer, def.path);
  const inheritedRaw = L.getPath(ctx.inherited, def.path);
  const effectiveInherited = inheritedRaw === undefined ? def.def : inheritedRaw;
  const inheritedScope = ctx.kind !== "global";
  const shown = (v: unknown) => (v === undefined ? "未设置" : typeof v === "object" ? "已配置" : String(v));
  const inheritLabel = (v: unknown) => (inheritedScope ? `继承（${shown(v)}）` : `默认（${shown(v)}）`);
  const placeholder = def.placeholder ?? (effectiveInherited === undefined || typeof effectiveInherited === "object"
    ? inheritLabel(effectiveInherited) : (inheritedScope ? "继承：" : "默认：") + String(effectiveInherited));
  const commit = (v: unknown) => { ctx.set(def.path, v); if (def.rerender) refreshMain(); touch(); };
  switch (def.type) {
    case "text": return h(Input, { type: "text", value: value ?? "", placeholder, spellcheck: "false", onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; commit(raw === "" ? undefined : raw); } });
    case "textarea": return h(Textarea, { rows: def.rows ?? 4, placeholder, spellcheck: "false", value: value ?? "", onInput: (e: Event) => { const raw = (e.target as HTMLTextAreaElement).value; commit(raw === "" ? undefined : raw); } });
    case "int": case "ratio": return h(Input, { type: "number", value: value ?? "", placeholder, min: def.min, max: def.max, step: def.type === "ratio" ? "0.05" : "1",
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
      return h(NativeSelect, { "aria-label": def.label, value: current, onChange: (e: Event) => { const next = (e.target as HTMLSelectElement).value; commit(next === "" ? undefined : next === "true"); } },
        h("option", { value: "" }, base), h("option", { value: "true" }, labels.true), h("option", { value: "false" }, labels.false));
    }
    case "select": return h(NativeSelect, { "aria-label": def.label, value: value === undefined ? "" : String(value), onChange: (e: Event) => { const next = (e.target as HTMLSelectElement).value; commit(next === "" ? undefined : next); } },
      h("option", { value: "" }, inheritLabel(def.labels?.[String(effectiveInherited)] ?? effectiveInherited)),
      (def.options ?? []).map((o) => h("option", { value: o }, def.labels?.[o] ?? o)));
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
    case "balance": {
      const specs = L.BALANCE_SPECS;
      const inheritedChoice = L.balanceChoice(effectiveInherited);
      const display = inheritedChoice ? specs[inheritedChoice].name : "无效配置";
      const current = value === undefined ? "" : L.balanceChoice(value) ?? "__invalid_balance__";
      return h(NativeSelect, { "aria-label": def.label, value: current, onChange: (e: Event) => {
        const next = (e.target as HTMLSelectElement).value;
        if (next === "__invalid_balance__") return;
        ctx.set(def.path, next === "" ? undefined : next); refreshMain(); touch();
      } },
        h("option", { value: "" }, inheritedScope ? `继承（${display}）` : `默认（${display}）`),
        Object.entries(specs).map(([id, spec]) => h("option", { value: id }, spec.name)),
        current === "__invalid_balance__" ? h("option", { value: "__invalid_balance__" }, `无效配置（${String(value)}）`) : null);
    }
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

    function renderField(ctx: FormCtx, def: SectionField, scopeErrors: { field: string; message: string }[]): VNode {
      const error = errorForField(scopeErrors, def.path);
      const value = L.getPath(ctx.layer, def.path);
      const own = def.own ?? value !== undefined;
      const reset = own && !def.noReset ? () => resetField(ctx.set, def.path) : undefined;
      const frame = (control: VNode, override?: { label?: string; hint?: string; noReset?: boolean }): VNode => FieldFrame(
        { label: override?.label ?? def.label, wide: def.wide, disabled: def.disabled, hint: override?.hint ?? def.hint, own, noReset: override?.noReset ?? def.noReset, error, reset },
        [control]);
      switch (def.type) {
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
        case "models": return frame(h(ModelsField, { ctx }));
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
      const protocol = (provider ? (layer.protocol ?? ctx.inherited.protocol ?? "responses") : (layer.protocol ?? ctx.inherited.protocol)) as PageProtocol | undefined;
      const title = kind === "global" ? "全局设置" : kind === "template" ? `模板：${name}` : String(layer.name || name);
      const intro = kind === "global" ? "所有供应商共用的默认值，供应商或模板中的同名选项优先。"
        : kind === "template" ? "可复用的配置片段，由供应商引用。" : `供应商 ID：${name}`;
      const scope = scopeOf(sel);
      const scopeErrors = errorsFor(scope);
      const sections = buildSections(provider, protocol, layer.compactionMode ?? ctx.inherited.compactionMode,
        { ...ctx.inherited.summary, ...layer.summary }, layer.sessionRotationFormat ?? ctx.inherited.sessionRotationFormat,
        layer.messageLimitFormat ?? ctx.inherited.messageLimitFormat);
      const ids = sections.map((_, i) => `sec-${i}`);
      const sectionHasError = (section: Section) => scopeErrors.some((e) => section.fields.some((f) => {
        const key = f.path.join(".");
        return e.field === key || e.field.startsWith(`${key}.`);
      }));
      const firstErrorTitle = sections.find((section) => sectionHasError(section))?.title;
      function sectionOpen(section: Section): boolean {
        return cardOpen(scope, section.title) || (!state.activeSection.has(scope) && firstErrorTitle === section.title);
      }
      function jump(index: number) {
        const section = sections[index];
        state.activeSection.set(scope, section.title);
        const el = document.getElementById(ids[index]);
        if (!el) return;
        if (el.tagName === "DETAILS") (el as HTMLDetailsElement).open = true;
        el.scrollIntoView?.();
      }
      function rename(to: string): boolean {
        if (!name || to.trim() === name) return true;
        return renameEntry(kind === "provider" ? "provider" : "template", name, to) !== false;
      }

      const identityField = kind === "global" ? null : FieldFrame({
        label: kind === "provider" ? "供应商 ID" : "模板名称", wide: true,
        hint: kind === "provider" ? "小写字母、数字、_ 或 -；修改后旧会话状态将无法恢复。" : "重命名会同步更新引用它的供应商。",
      }, [
        h(Input, {
          type: "text", value: name, spellcheck: "false",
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
        const sectionErrors = scopeErrors.filter((e) => section.fields.some((f) => {
          const key = f.path.join(".");
          return e.field === key || e.field.startsWith(`${key}.`);
        }));
        const badge = sectionErrors.length ? h(Badge, { variant: "destructive", class: "section-error-count", title: sectionErrors.length + " 个问题" }, String(sectionErrors.length)) : null;
        if (kind !== "global") {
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
          }, section.title, badge));
          return h("section", {
            role: "tabpanel", key: section.title, id: ids[index], "aria-labelledby": tabId, hidden: !selected, tabindex: 0,
          },
            section.desc ? h("p", { class: "card-desc" }, section.desc) : null,
            section.note ? h("p", { class: "hint warn" }, section.note) : null,
            h("div", { class: "grid" }, index === 0 ? identityField : null, ...section.fields.map((f) => renderField(ctx, f, scopeErrors))));
        }
        const openKey = `${scope}:${section.title}`;
        return h("details", {
          key: openKey,
          id: ids[index], class: "card collapsible", open: sectionOpen(section),
          onToggle: (e: Event) => setCardOpen(scope, section.title, (e.target as HTMLDetailsElement).open),
        },
          h("summary", {},
            h("span", { class: "section-chevron", "aria-hidden": "true" }, h(Icon, { name: "chevron-right", size: 15 })),
            h("div", { class: "card-title-block" },
              h("h3", {}, section.title),
              section.desc ? h("p", { class: "card-desc" }, section.desc) : null),
            badge),
          h("div", { class: "card-body" },
            section.note ? h("p", { class: "hint warn" }, section.note) : null,
            h("div", { class: "grid" }, section.fields.map((f) => renderField(ctx, f, scopeErrors)))));
      });

      if (kind !== "global") {
        return h("div", { class: "editor-form" },
          h(PageHead, { title, intro, actions }),
          h("div", { class: "editor-sections" },
            h("div", { role: "tablist", "aria-label": "配置分区" }, tabs),
            ...cards));
      }

      const notices = [
        Object.hasOwn(state.options, "pagePort") ? globalThis.AutocompactEditor?.portWarning ?? "" : "",
        !Object.keys(isObj(state.options.providers) ? state.options.providers : {}).length ? "可在导入/导出页载入配置文件并保存。" : "",
        "旧 Magpie 配置和凭据需自行清理。",
      ].filter(Boolean);

      return h("div", null,
        h(PageHead, { title, intro, actions }),
        h("div", { class: "stack config-notices" },
          notices.map((text) => h("p", { class: "notice muted" }, text))),
        h("nav", { class: "jump", "aria-label": "页内导航" }, sections.map((section, index) => h("button", { type: "button", class: "chip-link", onClick: () => jump(index) }, section.title))),
        ...cards);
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
          h("option", { value: "" }, ctx.kind !== "global" ? `继承（${inheritedMode}）` : "默认（关闭）"),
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
