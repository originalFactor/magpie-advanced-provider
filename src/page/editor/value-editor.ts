import { defineComponent, type PropType } from "vue";
import { h } from "./vnode.ts";
import { showStatus, uniqueName } from "./runtime.ts";
import { Button } from "./components/ui/button.ts";
import { Input } from "./components/ui/input.ts";
import { Textarea } from "./components/ui/textarea.ts";
import { NativeSelect } from "./components/ui/native-select.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

/** 任意嵌套选项按实际类型编辑；对象键与数组位置不解析为路径，保留自定义字段。 */
export const ValueEditor = defineComponent({
  name: "ValueEditor",
  props: {
    variants: Boolean,
    read: { type: Function as PropType<() => PageObject[string]>, required: true },
    write: { type: Function as PropType<(value: PageObject[string]) => void>, required: true },
    label: { type: String, required: true },
  },
  setup(props) {
    const kindOf = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value);
    const defaults: Record<string, unknown> = { string: "", number: 0, boolean: false, null: null, object: {}, array: [] };
    const types: Record<string, string> = { string: "文本", number: "数值", boolean: "布尔", null: "空值", object: "对象", array: "列表" };
    return () => {
      const value = props.read(), kind = kindOf(value);
      if (kind === "object" || kind === "array") {
        const entries: [string, unknown][] = kind === "array" ? (value as unknown[]).map((item, index) => [String(index), item]) : Object.entries(value as PageObject);
        const put = (key: string, next: unknown) => {
          const current = props.read();
          if (kind === "array") props.write((current as unknown[]).map((item, index) => String(index) === key ? next : item));
          else props.write(Object.fromEntries(Object.entries(current as PageObject).map(([name, item]) => [name, name === key ? next : item])));
        };
        return h("div", { class: "value-editor stack" },
          props.variants ? h(NativeSelect, { "aria-label": props.label + " 添加推理档位", value: "", onChange: (e: Event) => {
            const select = e.target as HTMLSelectElement;
            if (select.value) props.write({ ...(props.read() as PageObject), [select.value]: {} });
            select.value = "";
          } },
            h("option", { value: "" }, "添加标准推理档位…"),
            L.LEVELS.filter(level => !Object.hasOwn(value, level)).map(level => h("option", { value: level }, level))) : null,
          ...entries.map(([key, item]) => {
            const childLabel = `${props.label}.${key}`;
            const name = kind === "array" ? h("span", { class: "inline-title grow" }, `第 ${Number(key) + 1} 项`)
              : h(Input, { type: "text", value: key, "aria-label": `${childLabel} 名称`, spellcheck: "false", onChange: (e: Event) => {
                const next = (e.target as HTMLInputElement).value;
                if (!next.trim() || (next !== key && Object.hasOwn(props.read() as PageObject, next))) { (e.target as HTMLInputElement).value = key; showStatus("名称不能为空或重复", "error"); return; }
                props.write(Object.fromEntries(Object.entries(props.read() as PageObject).map(([n, entry]) => [n === key ? next : n, entry])));
              } });
            const type = h(NativeSelect, { "aria-label": `${childLabel} 类型`, value: kindOf(item), onChange: (e: Event) => { put(key, L.clone(defaults[(e.target as HTMLSelectElement).value])); } },
              Object.entries(types).map(([id, text]) => h("option", { value: id }, text)));
            const move = (offset: number, title: string, icon: "up" | "down") => {
              const index = Number(key), to = index + offset;
              return h(Button, { variant: "ghost", size: "icon-xs", disabled: to < 0 || to >= entries.length,
                "aria-label": title + " " + childLabel, onClick: () => {
                  const next = [...props.read() as unknown[]];
                  [next[index], next[to]] = [next[to], next[index]];
                  props.write(next);
                },
              }, h(Icon, { name: icon }));
            };
            return h("div", { class: "value-entry stack" }, h("div", { class: "row" }, name, type,
              ...(kind === "array" ? [move(-1, "上移", "up"), move(1, "下移", "down")] : []),
              h(Button, { variant: "ghost", size: "icon-xs", class: "ghost-icon", "aria-label": `移除 ${childLabel}`, onClick: () => {
                if (kind === "array") props.write((props.read() as unknown[]).filter((_, index) => String(index) !== key));
                else props.write(Object.fromEntries(Object.entries(props.read() as PageObject).filter(([n]) => n !== key)));
              } }, h(Icon, { name: "close" }))), h(ValueEditor, { read: () => (props.read() as PageObject)[key], write: (next: unknown) => put(key, next), label: childLabel }));
          }),
          h(Button, { variant: "ghost", size: "sm", class: "add-button",
            "aria-label": "添加 " + props.label + (kind === "array" ? " 列表项" : " 字段"), onClick: () => {
              if (kind === "array") props.write([...(props.read() as unknown[]), ""]);
              else props.write({ ...(props.read() as PageObject), [uniqueName(props.variants ? "custom" : "option", props.read() as PageObject)]: props.variants ? {} : "" });
          } }, h(Icon, { name: "plus", size: 14 }), kind === "array" ? "添加列表项" : props.variants ? "添加自定义档位" : "添加字段"));
      }
      if (kind === "boolean") return h("div", { class: "value-editor stack" }, h(NativeSelect, { "aria-label": props.label, value: String(value), onChange: (e: Event) => { props.write((e.target as HTMLSelectElement).value === "true"); } },
        h("option", { value: "true" }, "是"), h("option", { value: "false" }, "否")));
      if (kind === "null") return h("div", { class: "value-editor stack" }, h("span", { class: "hint" }, "null"));
      if (kind === "string") return h("div", { class: "value-editor stack" },
        h(Textarea, {
          rows: 2, value: value as string, "aria-label": props.label, spellcheck: "false",
          onInput: (e: Event) => { props.write((e.target as HTMLTextAreaElement).value); },
        }));
      if (kind === "number") return h("div", { class: "value-editor stack" },
        h(Input, {
          type: "number", step: "any", value: value as number, "aria-label": props.label, spellcheck: "false",
          onInput: (e: Event) => {
            const raw = (e.target as HTMLInputElement).value;
            if (!raw.trim() || !Number.isFinite(Number(raw))) return;
            props.write(Number(raw));
          },
        }));
      return null;
    };
  },
});
