import { defineComponent, type PropType } from "vue";
import { h } from "./vnode.ts";
import {
  addProvider, addTemplate, chrome, dirtyNow, isObj, listFor, navCount, save, select, state,
  type EntryKind, type FormSelection,
} from "./runtime.ts";
import { EmptyState, PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import FormView from "./form.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

export default defineComponent({
  name: "EntryList",
  props: {
    kind: { type: String as PropType<EntryKind>, required: true },
    selection: Object as PropType<Exclude<FormSelection, { kind: "global" }>>,
    saveDisabled: Boolean,
    saveLabel: String,
  },
  setup(props) {
    const close = () => select(listFor(props.kind));
    return () => {
      const { kind, selection } = props;
      const provider = kind === "provider";
      const title = provider ? "供应商" : "模板";
      const bucket = state.options[listFor(kind).kind];
      const entries = Object.entries(isObj(bucket) ? bucket : {});
      const providers = Object.values(state.options.providers ?? {}) as PageObject[];
      const intro = provider ? `已配置 ${entries.length} / ${L.MAX_PROVIDERS} 个供应商` : "在供应商的基本设置中选择模板，按引用顺序应用。";
      const create = h(Button, { size: "sm", onClick: provider ? addProvider : addTemplate }, h(Icon, { name: "plus" }), "新建" + title);
      return h("div", null,
        h(PageHead, { title, intro, actions: [create] }),
        entries.length ? h("div", { class: "entry-list" }, entries.map(([name, value]) => {
          const cfg = isObj(value) ? value : {};
          const label = provider ? String(cfg.name || name) : name;
          const target = { kind, name };
          const errors = navCount(target);
          const detail = provider ? L.mergedFor(state.options, cfg).protocol ?? "responses"
            : providers.filter((item) => L.asList(item?.templates).includes(name)).length + " 个供应商引用";
          return h("button", {
            type: "button", key: name, class: "entry-row", "aria-label": "编辑" + title + " " + label,
            onClick: () => select(target),
          },
            h("span", { class: "entry-name" }, h("strong", {}, label), label !== name ? h("small", {}, name) : null),
            h("span", { class: "entry-detail" }, detail),
            provider ? h("span", { class: "entry-state" }, h("span", { class: cfg.enabled === false ? "dot" : "dot on" }), cfg.enabled === false ? "已停用" : "已启用") : null,
            errors ? h(Badge, { variant: "destructive" }, errors + " 个问题") : null,
            h(Icon, { name: "chevron-right" }));
        })) : h(EmptyState, { title: "暂无" + title }),
        selection ? h("dialog", {
          class: "entry-editor", "aria-label": "编辑" + title,
          onVnodeMounted: ({ el }: { el: HTMLDialogElement }) => el.showModal(),
          onVnodeBeforeUnmount: ({ el }: { el: HTMLDialogElement }) => el.close(),
          onCancel: (event: Event) => { event.preventDefault(); close(); },
        },
          h(FormView, { key: chrome.renderVersion, selection }),
          h("footer", { class: "editor-footer" },
            h("output", { class: chrome.statusClass }, chrome.statusText || (dirtyNow() ? "未保存" : "")),
            h(Button, { size: "sm", variant: "outline", onClick: close }, "关闭"),
            h(Button, { size: "sm", disabled: props.saveDisabled, onClick: () => void save() }, props.saveLabel))) : null);
    };
  },
});
