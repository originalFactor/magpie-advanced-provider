// 基础字段控件（Vue）：字段外壳、密钥输入、列表/键值编辑器与图形化 Cron；各表单复用。
import { computed, defineComponent, ref, type PropType, type VNode } from "vue";
import { h } from "./vnode.ts";
import Icon from "./icons.ts";
import { refreshMain, touch } from "./runtime.ts";
import { Button } from "./components/ui/button.ts";
import { Input } from "./components/ui/input.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import { cn } from "./lib/utils.ts";

const L = globalThis.AutocompactLogic;

export interface FieldFrameProps {
  label: string;
  wide?: boolean;
  disabled?: boolean;
  hint?: string;
  own?: boolean;
  noReset?: boolean;
  error?: string;
  reset?: () => void;
  actions?: VNode | VNode[];
}

/** 字段外壳：标题、重置按钮、控件、提示与错误文本。 */
export function FieldFrame(props: FieldFrameProps, children: (VNode | null | undefined | false)[]): VNode {
  const invalid = !!props.error && props.error.length > 0;
  const actions = props.actions ? (Array.isArray(props.actions) ? props.actions : [props.actions]) : [];
  const reset = props.own && !props.noReset && props.reset
    ? h(Button, { variant: "ghost", size: "xs", class: "field-reset", title: "清除此项，恢复继承或默认值", onClick: props.reset }, "重置")
    : null;
  return h("div", { class: cn("field", props.wide && "wide", props.disabled && "disabled", invalid && "invalid") },
    h("div", { class: "field-head" },
      h("label", {}, props.label),
      actions.length ? h("div", { class: "field-actions" }, ...actions, reset) : reset),
    ...children.filter((child): child is VNode => child !== null && child !== undefined && child !== false),
    props.hint ? h("p", { class: "hint" }, props.hint) : null,
    h("span", { class: "error-text", role: "alert" }, props.error));
}

export const SecretInput = defineComponent({
  name: "SecretInput",
  props: {
    label: { type: String, required: true },
    caption: String,
    modelValue: { type: String as PropType<string | undefined>, default: undefined },
    placeholder: String,
    onInput: { type: Function as PropType<(value: string) => void>, required: true },
  },
  setup(props) {
    const visible = ref(false);
    return () => h("label", { class: "inline grow" },
      h("span", { class: "inline-label" }, props.caption ?? props.label),
      h("div", { class: "input-affix" },
        h(Input, {
          type: visible.value ? "text" : "password", value: props.modelValue ?? "", placeholder: props.placeholder, autocomplete: "off", spellcheck: "false",
          "aria-label": props.label,
          onInput: (event: Event) => props.onInput((event.target as HTMLInputElement).value),
        }),
        h(Button, {
          variant: "ghost", size: "icon-sm", class: "affix-button", title: `显示/隐藏${props.label}`, "aria-label": `显示/隐藏${props.label}`,
          onClick: () => { visible.value = !visible.value; },
        }, h(Icon, { name: visible.value ? "eye-off" : "eye" }))));
  },
});

/** 已选项由父级持有，输入框只保留尚未确认的文字。 */
export const TagList = defineComponent({
  name: "TagList",
  props: {
    label: { type: String, required: true },
    items: { type: Array as PropType<string[]>, required: true },
    choices: Object as PropType<Record<string, string>>,
    list: String,
    reorderable: Boolean,
    placeholder: String,
    onChange: { type: Function as PropType<(items: string[]) => void>, required: true },
  },
  setup(props) {
    const draft = ref("");
    const separators = /[,，\r\n\t]+/;
    function add(raw: string) {
      const next = [...props.items];
      for (const part of raw.split(separators)) {
        const item = part.trim();
        if (item && !next.includes(item)) next.push(item);
      }
      draft.value = "";
      if (next.length !== props.items.length) props.onChange(next);
    }
    function moveEarlier(index: number) {
      const next = [...props.items];
      [next[index - 1], next[index]] = [next[index], next[index - 1]];
      props.onChange(next);
    }
    return () => h("div", { class: "tag-list" },
      h("div", { class: "tag-items" },
        ...Object.entries(props.choices ?? {}).map(([id, title]) => {
          const selected = props.items.includes(id);
          return h("button", { key: id, type: "button", class: "tag-option", "aria-label": props.label + " " + title,
            "aria-pressed": selected, onClick: () => props.onChange(selected ? props.items.filter(item => item !== id) : [...props.items, id]),
          }, selected ? h(Icon, { name: "check", size: 13 }) : null, title);
        }),
        ...props.items.map((item, index) => props.choices && Object.hasOwn(props.choices, item) ? null :
          h("span", { class: "tag-item", key: item }, h("span", {}, item),
            props.reorderable && index > 0 ? h(Button, { variant: "ghost", size: "icon-xs", title: "前移", "aria-label": "前移 " + props.label + " " + item,
              onClick: () => moveEarlier(index),
            }, h(Icon, { name: "up", size: 13 })) : null,
            h(Button, { variant: "ghost", size: "icon-xs", "aria-label": "移除 " + props.label + " " + item,
              onClick: () => props.onChange(props.items.filter((_, i) => i !== index)),
            }, h(Icon, { name: "close", size: 13 }))))),
      h("div", { class: "row" },
        h(Input, {
          type: "text", value: draft.value, list: props.list, "aria-label": props.label, placeholder: props.placeholder ?? "输入后回车，或粘贴多项",
          autocomplete: "off", spellcheck: "false",
          onInput: (e: Event) => { draft.value = (e.target as HTMLInputElement).value; },
          onChange: (e: Event) => add((e.target as HTMLInputElement).value),
          onKeydown: (e: KeyboardEvent) => {
            if (e.isComposing || !["Enter", ",", "，"].includes(e.key)) return;
            e.preventDefault();
            add(draft.value);
          },
          onPaste: (e: ClipboardEvent) => {
            const text = e.clipboardData?.getData("text/plain");
            if (!text || !separators.test(text)) return;
            e.preventDefault();
            const input = e.target as HTMLInputElement;
            add(input.value.slice(0, input.selectionStart ?? 0) + text + input.value.slice(input.selectionEnd ?? 0));
          },
        }),
        h(Button, { variant: "outline", size: "sm", "aria-label": "添加" + props.label,
          onMousedown: (e: MouseEvent) => e.preventDefault(), onClick: () => add(draft.value),
        }, h(Icon, { name: "plus", size: 14 }), "添加")));
  },
});

const outputTypes = { text: "文本", image: "图片", audio: "音频", video: "视频" };
const inputTypes = { ...outputTypes, pdf: "PDF" };

export function modalityField(alias: string, kind: "input" | "output", items: string[], onChange: (items: string[]) => void) {
  const label = kind === "input" ? "输入模态" : "输出模态";
  return h("fieldset", { class: "modality-field" }, h("legend", {}, label),
    h(TagList, { label: alias + " " + label, items, choices: kind === "input" ? inputTypes : outputTypes, placeholder: "自定义模态", onChange }));
}

export const ListEditor = defineComponent({
  name: "ListEditor",
  props: {
    items: { type: Array as PropType<string[]>, required: true },
    addLabel: { type: String, required: true },
    placeholder: String,
    secret: Boolean,
    ariaLabel: String,
    onChange: { type: Function as PropType<(items: string[]) => void>, required: true },
  },
  setup(props) {
    const visible = ref<Record<number, boolean>>({});
    const list = (): string[] => (props.items.length ? [...props.items] : [""]);
    const write = (next: string[]) => { props.onChange(next); touch(); };
    return () => h("div", { class: "list" },
      ...list().map((item, index) => h("div", { class: "row" },
        h(Input, {
          type: props.secret && !visible.value[index] ? "password" : "text", value: item, autocomplete: "off", spellcheck: "false", placeholder: props.placeholder ?? "",
          ...(props.secret ? { "aria-label": index === 0 ? (props.ariaLabel ?? "密钥") : `${props.ariaLabel ?? "密钥"} ${index + 1}` } : {}),
          onInput: (event: Event) => { const next = list(); next[index] = (event.target as HTMLInputElement).value; write(next); },
        }),
        props.secret ? h(Button, {
          variant: "ghost", size: "icon-sm", class: "ghost-icon", title: "显示/隐藏", "aria-label": "显示/隐藏",
          onClick: () => { visible.value = { ...visible.value, [index]: !visible.value[index] }; },
        }, h(Icon, { name: visible.value[index] ? "eye-off" : "eye" })) : null,
        h(Button, {
          variant: "ghost", size: "icon-sm", class: "ghost-icon", title: "移除", "aria-label": "移除",
          onClick: () => { const next = list(); next.splice(index, 1); write(next); },
        }, h(Icon, { name: "close" })))),
      h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { const next = list(); next.push(""); write(next); } }, props.addLabel));
  },
});

export const KvList = defineComponent({
  name: "KvList",
  props: {
    entries: { type: Array as PropType<[string, unknown][]>, required: true },
    addLabel: { type: String, required: true },
    onChange: { type: Function as PropType<(entries: [string, unknown][]) => void>, required: true },
  },
  setup(props) {
    const copy = (): [string, unknown][] => props.entries.map(([name, value]) => [name, value]);
    const write = (next: [string, unknown][]) => { props.onChange(next); touch(); };
    return () => h("div", { class: "list" },
      ...props.entries.map(([name, value], index) => h("div", { class: "row" },
        h(Input, {
          type: "text", value: name, placeholder: "名称", spellcheck: "false", "aria-label": "名称",
          onChange: (event: Event) => { const next = copy(); next[index][0] = (event.target as HTMLInputElement).value; write(next); },
        }),
        h(Input, {
          type: "text", value: String(value ?? ""), placeholder: "值", spellcheck: "false", "aria-label": "值",
          onInput: (event: Event) => { const next = copy(); next[index][1] = (event.target as HTMLInputElement).value; write(next); },
        }),
        h(Button, {
          variant: "ghost", size: "icon-sm", class: "ghost-icon", title: "移除", "aria-label": "移除",
          onClick: () => { const next = copy(); next.splice(index, 1); write(next); },
        }, h(Icon, { name: "close" })))),
      h(Button, {
        variant: "ghost", size: "sm", class: "add-button",
        onClick: () => { const next = copy(); let name = "x-header", k = 2; while (next.some(([n]) => n === name)) name = `x-header-${k++}`; next.push([name, ""]); write(next); },
      }, props.addLabel));
  },
});

// ---------- 图形化 Cron ----------
const cronUnits = [
  { name: "分钟", start: 0, count: 60, every: "每分钟" },
  { name: "小时", start: 0, count: 24, every: "每小时" },
  { name: "日期", start: 1, count: 31, every: "不限" },
  { name: "月份", start: 1, count: 12, every: "每月" },
  { name: "星期", start: 0, count: 7, every: "不限" },
];
const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const weekdayEvery = ["分钟", "小时", "天", "个月"];

function cronLabel(index: number, n: number): string {
  return index === 4 ? weekday[n] : String(n).padStart(2, "0");
}

export const CronEditor = defineComponent({
  name: "CronEditor",
  props: {
    value: { type: String as PropType<string | undefined>, default: undefined },
    inherit: { type: String, required: true },
    placeholder: String,
    commit: { type: Function as PropType<(value?: string) => void>, required: true },
  },
  setup(props) {
    const active = ref(-1);
    const schedule = computed(() => L.checkinCron.parse(props.value === undefined ? props.inherit : props.value));
    const replace = (part: string, index: number) => {
      const parsed = schedule.value;
      if (!parsed || parsed.fields[index] === part) return;
      const fields = [...parsed.fields];
      fields[index] = part;
      props.commit(fields.join(" "));
    };
    const toggleDay = (index: number, n: number) => {
      const parsed = schedule.value;
      if (!parsed) return;
      const selected = new Set(parsed.fields[index] === "*" ? [] : parsed.values[index]);
      if (!selected.delete(n)) selected.add(n);
      replace(selected.size ? [...selected].sort((a, b) => a - b).join(",") : "*", index);
    };
    const summarize = (index: number, part: string, values: ReadonlySet<number>) => {
      if (part === "*") return cronUnits[index].every;
      if (values.size === 1) return cronLabel(index, values.values().next().value!);
      if (index === 4 && part === "1-5") return "周一至五";
      if (index === 4 && part === "0,6") return "周末";
      if (part.length > 6) return `${values.size} 项`;
      return part;
    };
    return () => {
      const parsed = schedule.value;
      const current = active.value;
      const part = parsed ? parsed.fields[current] : "";
      return h("div", { class: "stack" },
        h(Input, {
          type: "text", class: "mono cron-input", "aria-label": "签到 Cron", spellcheck: "false", value: props.value ?? "", placeholder: props.placeholder,
          onInput: (event: Event) => { const raw = (event.target as HTMLInputElement).value; props.commit(raw === "" ? undefined : raw); },
        }),
        h("div", { class: "cron-graphic", hidden: !parsed },
          h("div", { class: "cron-fields" }, cronUnits.map((unit, index) => {
            const field = parsed ? parsed.fields[index] : "";
            return h("button", {
              type: "button", "aria-label": `编辑${unit.name}`, "aria-describedby": `cron-value-${index}`, "aria-expanded": String(current === index), title: field,
              onClick: () => { active.value = active.value === index ? -1 : index; },
            }, unit.name, h("strong", { id: `cron-value-${index}` }, parsed ? summarize(index, field, parsed.values[index]) : ""));
          })),
          h("div", { class: "cron-panel", hidden: current === -1 || !parsed }, !parsed || current === -1 ? null : (() => {
            const { name, start, count } = cronUnits[current];
            const stride = part.startsWith("*/") ? Number(part.slice(2)) : 0;
            const strideValue = stride > 1 && stride < count ? String(stride) : "";
            return [
              h("div", { class: "cron-tools" },
                h(Button, { variant: "outline", size: "xs", onClick: () => replace("*", current) }, "不限"),
                current === 4 ? null : h(NativeSelect, {
                  "aria-label": `${name}步长`, value: strideValue,
                  onChange: (event: Event) => replace(`*/${(event.target as HTMLSelectElement).value}`, current),
                }, h("option", { value: "", disabled: true }, "选择步长"),
                  Array.from({ length: count - 2 }, (_, i) => h("option", { value: String(i + 2) }, `每 ${i + 2} ${weekdayEvery[current]}`))),
                current === 4 ? [
                  h(Button, { variant: "outline", size: "xs", onClick: () => replace("1-5", current) }, "周一至周五"),
                  h(Button, { variant: "outline", size: "xs", onClick: () => replace("0,6", current) }, "周末"),
                ] : null,
                h("span", { class: "hint" }, "可多选，取消最后一项恢复不限")),
              h("div", { class: `cron-values cron-values-${current}`, role: "group", "aria-label": name },
                Array.from({ length: count }, (_, i) => {
                  const n = start + i;
                  const pressed = part !== "*" && parsed.values[current].has(n);
                  return h("button", {
                    type: "button", "aria-label": `${name} ${cronLabel(current, n)}`, "aria-pressed": String(pressed),
                    onClick: () => toggleDay(current, n),
                  }, cronLabel(current, n));
                })),
            ];
          })()),
          h("p", { class: "hint" }, parsed && parsed.fields[2] !== "*" && parsed.fields[4] !== "*" ? (parsed.both ? "日期和星期需同时匹配。" : "日期和星期匹配任一项即可。") : "")),
      );
    };
  },
});

/** 字段重置：清除图层值并刷新表单。 */
export function resetField(set: (path: string[], value: unknown) => void, path: string[]): void {
  set(path, undefined);
  refreshMain();
  touch();
}
