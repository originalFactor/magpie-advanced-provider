import { defineComponent, nextTick, onBeforeUnmount, ref, watch, type PropType } from "vue";
import { h } from "./vnode.ts";
import {
  addProvider, addTemplate, chrome, dirtyNow, entryNames, isObj, listFor, moveEntry, navCount, save, select, setCardLayout, state,
  type EntryKind, type FormSelection,
} from "./runtime.ts";
import { EmptyState, PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import FormView from "./form.ts";
import { loadPreview, previews } from "./models.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

export default defineComponent({
  name: "EntryList",
  props: {
    kind: { type: String as PropType<EntryKind>, required: true },
    selection: Object as PropType<FormSelection>,
    saveDisabled: Boolean,
    saveLabel: String,
  },
  setup(props) {
    watch([() => props.kind, () => chrome.revision], ([kind, revision], _, onCleanup) => {
      previews.clear();
      if (kind !== "provider" || !revision) return;
      const saved = JSON.parse(state.saved);
      const queue = Object.keys(saved.providers ?? {}).filter(name => {
        const cfg = saved.providers[name];
        return isObj(cfg) && cfg.enabled !== false && L.mergedFor(saved, cfg).models === undefined;
      });
      for (const name of queue) previews.set(name, { loading: false });
      onCleanup(() => { queue.length = 0; });
      async function worker() {
        while (queue.length) {
          const name = queue.shift()!;
          const preview = previews.get(name);
          if (preview && !preview.ids && !preview.error) await loadPreview(name);
        }
      }
      for (let i = 0; i < 4; i++) void worker();
    }, { immediate: true });

    const close = () => select(listFor(props.kind));
    const dragging = ref<string>();
    const over = ref<string>();
    let scrollFrame = 0;
    let x = 0, y = 0;

    function hitTest() {
      return document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-entry]")?.dataset.entry;
    }
    function scrollEdge() {
      const top = document.querySelector(".topbar")!.getBoundingClientRect().bottom;
      const delta = y < top + 48 ? -12 : y > window.innerHeight - 48 ? 12 : 0;
      if (delta) {
        window.scrollBy(0, delta);
        over.value = hitTest();
        scrollFrame = requestAnimationFrame(scrollEdge);
      } else scrollFrame = 0;
    }
    function cancel() {
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
      dragging.value = over.value = undefined;
    }
    onBeforeUnmount(cancel);

    function handle(name: string, index: number) {
      return h(Button, {
        variant: "ghost", size: "icon-sm", class: "entry-handle", title: "拖动排序，或使用方向键移动",
        "aria-label": "调整顺序 " + name,
        onPointerdown(event: PointerEvent) {
          if (event.button !== 0 || dragging.value !== undefined) return;
          (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
          dragging.value = name;
        },
        onPointermove(event: PointerEvent) {
          if (dragging.value !== name) return;
          x = event.clientX;
          y = event.clientY;
          over.value = hitTest();
          if (!scrollFrame) scrollEdge();
        },
        onPointerup(event: PointerEvent) {
          if (dragging.value !== name) return;
          x = event.clientX;
          y = event.clientY;
          const target = hitTest();
          cancel();
          if (target !== undefined) moveEntry(props.kind, name, entryNames(props.kind).indexOf(target));
        },
        onLostpointercapture: cancel,
        onPointercancel: cancel,
        onKeydown(event: KeyboardEvent) {
          if (event.key === "Escape") return cancel();
          const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const button = event.currentTarget as HTMLElement;
          moveEntry(props.kind, name, index + step);
          void nextTick(() => button.focus());
        },
      }, h(Icon, { name: "grip" }));
    }

    return () => {
      const { kind, selection } = props;
      const provider = kind === "provider";
      const title = provider ? "供应商" : "模板";
      const bucket = state.options[listFor(kind).kind];
      const entries = entryNames(kind);
      const cards = chrome.cardLayout[kind];
      const layouts = h("div", { class: "entry-layout", role: "group", "aria-label": "显示布局" },
        ...(["list", "cards"] as const).map((mode) => {
          const label = mode === "cards" ? "卡片" : "列表";
          return h(Button, {
            variant: "ghost", size: "sm", "aria-pressed": cards === (mode === "cards"),
            onClick: () => setCardLayout(kind, mode === "cards"),
          }, h(Icon, { name: mode }), label);
        }));
      const providers = Object.values(state.options.providers ?? {}) as PageObject[];
      const intro = provider ? `已配置 ${entries.length} / ${L.MAX_PROVIDERS} 个供应商` : "在供应商的基本设置中选择模板，按引用顺序应用。";
      const create = h(Button, { size: "sm", onClick: provider ? addProvider : addTemplate }, h(Icon, { name: "plus" }), "新建" + title);
      const defaults = { kind: "defaultTemplate" } as const;
      const errors = navCount(defaults);
      const fixed = provider ? null : h("div", { class: "entry-item" },
        h("button", { type: "button", class: "entry-row", "aria-label": "编辑模板 默认模板", onClick: () => select(defaults) },
          h("span", { class: "entry-name" }, h("strong", {}, "默认模板")),
          h("span", { class: "entry-detail" }, "所有供应商固定继承"),
          errors ? h(Badge, { variant: "destructive" }, errors + " 个问题") : null,
          h(Icon, { name: "chevron-right" })));
      return h("div", null,
        h(PageHead, { title, intro, actions: [layouts, create] }),
        fixed || entries.length ? h("div", { class: cards ? "entry-cards" : "entry-list" }, fixed, ...entries.map((name, index) => {
          const value = bucket[name];
          const cfg = isObj(value) ? value : {};
          const label = provider ? String(cfg.name || name) : name;
          const target = { kind, name };
          const errors = navCount(target);
          const effective = provider ? L.mergedFor(state.options, cfg) : undefined;
          const detail = provider ? L.providerProtocols(effective).join("、")
            : providers.filter((item) => L.asList(item?.templates).includes(name)).length + " 个供应商引用";
          const modelConfig = effective?.models;
          const preview = provider && cfg.enabled !== false ? previews.get(name) : undefined;
          const modelCount = Array.isArray(modelConfig) ? new Set(modelConfig).size
            : isObj(modelConfig) ? Object.keys(modelConfig).length : preview?.ids?.length;
          const modelText = modelCount !== undefined ? modelCount + " 个模型"
            : !preview ? "模型 —" : preview.error ? "获取失败" : "获取中…";
          return h("div", {
            key: name, "data-entry": name,
            class: ["entry-item", { dragging: dragging.value === name, "drag-over": over.value === name && dragging.value !== name }],
          },
          entries.length > 1 ? handle(name, index) : null,
          h("button", {
            type: "button", class: "entry-row", "aria-label": "编辑" + title + " " + label,
            onClick: () => select(target),
          },
            h("span", { class: "entry-name" }, h("strong", {}, label), label !== name ? h("small", {}, name) : null,
              provider && cards ? h(Badge, { variant: "secondary", class: "entry-model-count", title: preview?.error }, modelText) : null),
            h("span", { class: "entry-detail" }, detail, provider && !cards ? " · " + modelText : null),
            provider ? h("span", { class: "entry-state" }, h("span", { class: cfg.enabled === false ? "dot" : "dot on" }), cfg.enabled === false ? "已停用" : "已启用") : null,
            errors ? h(Badge, { variant: "destructive" }, errors + " 个问题") : null,
            h(Icon, { name: "chevron-right" })));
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
