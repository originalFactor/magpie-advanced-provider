// 路由管理页：接管路由开关、供应商优先级拖动与公开模型声明覆盖。
import { computed, defineComponent, ref, type VNode } from "vue";
import { h } from "./vnode.ts";
import { state, chrome, touch, refreshMain, isObj, cardOpen, setCardOpen } from "./runtime.ts";
import Icon from "./icons.ts";
import { FieldFrame, TagList, modalityField } from "./fields.ts";
import { PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import { Input } from "./components/ui/input.ts";
import { ValueEditor } from "./value-editor.ts";
import { NativeSelect } from "./components/ui/native-select.ts";

const L = globalThis.AutocompactLogic;

function takeoverObject(create = false): PageObject | undefined {
  if (!create) return isObj(state.options.takeoverRouting) ? state.options.takeoverRouting : undefined;
  if (!isObj(state.options.takeoverRouting)) state.options.takeoverRouting = {};
  return state.options.takeoverRouting;
}

function sectionHead(title: string, desc: string): VNode[] {
  return [
    h("span", { class: "section-chevron", "aria-hidden": "true" }, h(Icon, { name: "chevron-right", size: 15 })),
    h("div", { class: "card-title-block" }, h("h3", {}, title), h("p", { class: "card-desc" }, desc)),
  ];
}

export default defineComponent({
  name: "RoutesPage",
  setup() {
    const announcement = ref("");
    const newAlias = ref("");
    const editingAlias = ref("");
    const draggingId = ref<string | null>(null);
    const dragOverId = ref<string | null>(null);
    let drag: { id: string; from: number; row: HTMLElement; pointerId: number } | undefined;

    const derived = computed(() => {
      const taken = takeoverObject() ?? {};
      const providers = isObj(state.options.providers) ? state.options.providers : {};
      const enabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled !== false).map(([id]) => id);
      const targets = new Map<string, string>();
      const result = L.takeoverDerived(state.options, chrome.discoveredCatalog, targets);
      const disabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled === false).map(([id]) => id);
      const order = taken.perProvider === true ? [] : L.effectiveRouteOrder(taken.order, enabledIds);
      return { derived: result, order, disabledIds, providers, targets, suggestions: [...targets.keys()].sort() };
    });

    function saveOrder(next: string[], message: string): void {
      takeoverObject(true)!.order = next;
      announcement.value = message;
      refreshMain();
    }
    function moveRoute(from: number, to: number): void {
      const order = derived.value.order;
      if (to < 0 || to >= order.length || from === to) return;
      const next = [...order];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      saveOrder(next, `${moved} 已移至优先级 ${to + 1}`);
    }

    function onDragMove(event: PointerEvent): void {
      if (!drag) return;
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".route-row");
      dragOverId.value = target instanceof HTMLElement && target.dataset.route && target.dataset.route !== drag.id ? target.dataset.route : null;
    }
    function onDragEnd(event: PointerEvent): void {
      if (!drag) return;
      const target = document.elementFromPoint(event.clientX, event.clientY)?.closest(".route-row");
      const from = drag.from;
      const targetId = target instanceof HTMLElement ? target.dataset.route : undefined;
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragCancel);
      draggingId.value = null;
      dragOverId.value = null;
      drag = undefined;
      if (targetId) moveRoute(from, derived.value.order.indexOf(targetId));
    }
    function onDragCancel(): void {
      window.removeEventListener("pointermove", onDragMove);
      window.removeEventListener("pointerup", onDragEnd);
      window.removeEventListener("pointercancel", onDragCancel);
      draggingId.value = null;
      dragOverId.value = null;
      drag = undefined;
    }
    function startDrag(event: PointerEvent, id: string, index: number): void {
      event.preventDefault();
      const row = (event.currentTarget as HTMLElement).closest(".route-row") as HTMLElement;
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      drag = { id, from: index, row, pointerId: event.pointerId };
      draggingId.value = id;
      window.addEventListener("pointermove", onDragMove);
      window.addEventListener("pointerup", onDragEnd);
      window.addEventListener("pointercancel", onDragCancel);
    }

    function providerField(key: "id" | "name", label: string, placeholder: string, hint?: string) {
      const provider = takeoverObject()?.provider;
      const value = isObj(provider) ? provider[key] : undefined;
      return FieldFrame({ label, hint }, [
        h(Input, { type: "text", value: typeof value === "string" ? value : "", placeholder, "aria-label": label, spellcheck: "false",
          onInput: (e: Event) => {
            const target = takeoverObject(true)!;
            const entry = isObj(target.provider) ? target.provider as PageObject : (target.provider = {});
            const next = (e.target as HTMLInputElement).value;
            if (next === "") delete entry[key]; else entry[key] = next;
            if (!Object.keys(entry).length) delete target.provider;
            touch();
          } }),
      ]);
    }

    function readMeta(alias: string, key: string): unknown {
      const takeover = takeoverObject() ?? {};
      const metadata = isObj(takeover.metadata) ? takeover.metadata : {};
      return isObj(metadata[alias]) ? (metadata[alias] as PageObject)[key] : undefined;
    }
    function writeMeta(alias: string, key: string, value: unknown): void {
      const target = takeoverObject(true)!;
      const bucket = isObj(target.metadata) ? target.metadata as PageObject : (target.metadata = {});
      const entry = isObj(bucket[alias]) ? bucket[alias] as PageObject : (bucket[alias] = {});
      if (value === undefined) delete entry[key]; else entry[key] = value;
      touch();
    }
    function removeAlias(alias: string): void {
      if (editingAlias.value === alias) editingAlias.value = "";
      const target = takeoverObject(true)!;
      if (isObj(target.metadata)) {
        delete (target.metadata as PageObject)[alias];
        if (!Object.keys(target.metadata as PageObject).length) delete target.metadata;
      }
      refreshMain();
    }
    function writeModalities(alias: string, key: "input" | "output", items: string[]): void {
      const previous = isObj(readMeta(alias, "modalities")) ? L.clone(readMeta(alias, "modalities")) as PageObject : {};
      if (items.length) previous[key] = items; else delete previous[key];
      writeMeta(alias, "modalities", Object.keys(previous).length ? previous : undefined);
    }

    function boolControl(alias: string, key: string, label: string): VNode {
      const value = readMeta(alias, key);
      return h("label", { class: "inline" }, label, h(NativeSelect, { "aria-label": `${alias} ${label}`, value: value === undefined ? "" : String(value), onChange: (e: Event) => {
        const next = (e.target as HTMLSelectElement).value;
        writeMeta(alias, key, next === "" ? undefined : next === "true");
      } },
        h("option", { value: "" }, "推导"),
        h("option", { value: "true" }, "是"),
        h("option", { value: "false" }, "否")));
    }
    function numberControl(alias: string, key: string, label: string, path: "limit" | "cost"): VNode {
      const parent = readMeta(alias, path);
      const value = isObj(parent) ? (parent as PageObject)[key] : undefined;
      return h("label", { class: "inline" }, label, h(Input, { type: "number", min: "0", step: "any", value: typeof value === "number" ? value : "", placeholder: "推导", "aria-label": `${alias} ${label}`,
        onInput: (e: Event) => {
          const raw = (e.target as HTMLInputElement).value.trim();
          const previous = isObj(readMeta(alias, path)) ? L.clone(readMeta(alias, path)) as PageObject : {};
          if (raw === "") delete previous[key]; else previous[key] = Number(raw);
          writeMeta(alias, path, Object.keys(previous).length ? previous : undefined);
        } }));
    }
    function listControl(alias: string, key: "input" | "output"): VNode {
      const parent = readMeta(alias, "modalities");
      const value = isObj(parent) ? parent[key] : undefined;
      return modalityField(alias, key, Array.isArray(value) ? value : [], items => writeModalities(alias, key, items));
    }
    function objectControl(alias: string, key: "options" | "variants", title: string): VNode {
      return h("div", { class: "stack" },
        h("div", { class: "field-head" }, h("strong", { class: "inline-title" }, title),
          readMeta(alias, key) !== undefined ? h(Button, { variant: "ghost", size: "xs",
            "aria-label": alias + " 恢复推导" + title, onClick: () => writeMeta(alias, key, undefined),
          }, "恢复推导") : null),
        h(ValueEditor, {
          variants: key === "variants", label: alias + " " + key, read: () => readMeta(alias, key) ?? {},
          write: (value: PageObject) => writeMeta(alias, key, value),
        }));
    }

    return () => {
      const takeover = takeoverObject() ?? {};
      const { derived: derivedMap, order, disabledIds, providers, targets, suggestions } = derived.value;
      const metadata = isObj(takeover.metadata) ? takeover.metadata as PageObject : {};
      const aliases = Object.keys(metadata);
      const rows = order.map((id, index) => {
        const cfg = providers[id] ?? {};
        const models = Object.entries(derivedMap).filter(([, entry]) => entry.providers.includes(id)).map(([alias]) => alias);
        const shared = models.filter((alias) => (derivedMap[alias]?.providers.length ?? 0) > 1);
        const rowClass = ["route-row", draggingId.value === id ? "dragging" : "", dragOverId.value === id ? "drag-over" : ""].filter(Boolean).join(" ");
        const name = isObj(cfg) && typeof cfg.name === "string" && cfg.name ? cfg.name : id;
        return h("div", { class: rowClass, "data-route": id, key: id },
          h("span", { class: "route-rank" }, String(index + 1)),
          h(Button, { variant: "ghost", size: "icon-sm", class: "route-handle", title: `拖动调整 ${id} 的优先级`, "aria-label": `拖动调整 ${id} 的优先级`,
            onPointerdown: (e: PointerEvent) => startDrag(e, id, index),
            onKeydown: (e: KeyboardEvent) => { if (e.key === "ArrowUp") { e.preventDefault(); moveRoute(index, index - 1); } if (e.key === "ArrowDown") { e.preventDefault(); moveRoute(index, index + 1); } },
          }, h(Icon, { name: "grip" })),
          h("div", { class: "route-info" },
            h("div", { class: "route-title-row" }, h("strong", {}, name), h(Badge, { variant: "secondary", class: "route-id-badge" }, id)),
            h("p", { class: "hint" }, `协议 ${L.providerProtocols(L.mergedFor(state.options, cfg)).join("、")}；公开模型 ${models.length ? models.join("、") : "暂无"}${shared.length ? `；重叠：${shared.join("、")}` : ""}`)),
          h("div", { class: "route-actions" },
            h(Button, { variant: "ghost", size: "icon-sm", title: "提高优先级", "aria-label": `提高 ${id} 的优先级`, disabled: index === 0, onClick: () => moveRoute(index, index - 1) }, h(Icon, { name: "up" })),
            h(Button, { variant: "ghost", size: "icon-sm", title: "降低优先级", "aria-label": `降低 ${id} 的优先级`, disabled: index === order.length - 1, onClick: () => moveRoute(index, index + 1) }, h(Icon, { name: "down" }))));
      });

      const mappings = aliases.map((alias) => {
        const raw = readMeta(alias, "targets");
        const items: string[] = Array.isArray(raw) ? raw : [];
        const first = items.find(item => targets.has(item));
        const inferred = items.length ? first && targets.get(first) : derivedMap[alias]?.protocols?.[0];
        const expanded = editingAlias.value === alias;
        const protocolValue = readMeta(alias, "protocol");
        const nameValue = readMeta(alias, "name");
        const customized = Object.keys(metadata[alias]).some(key => key !== "targets");
        return h("tbody", { key: alias },
          h("tr", { class: "mapping-row" },
            h("th", { scope: "row" }, alias, !inferred ? h("p", { class: "hint" }, "暂无可用上游") : null),
            h("td", { class: "mapping-targets" }, h(TagList, {
              label: `${alias} 映射目标`, items, list: "route-targets", reorderable: true,
              placeholder: items.length ? "添加备用目标" : "留空沿用同名模型",
              onChange: (next: string[]) => writeMeta(alias, "targets", next.length ? next : undefined),
            })),
            h("td", {}, h("div", { class: "route-actions" },
              h(Button, { variant: "outline", size: "sm", "aria-expanded": expanded, "aria-label": `${alias} 元数据`,
                onClick: () => { editingAlias.value = expanded ? "" : alias; } },
                h(Icon, { name: "chevron-right", size: 14 }), customized ? "已覆盖" : "元数据"),
              h(Button, { variant: "ghost", size: "icon-sm", title: "删除映射", "aria-label": `删除映射 ${alias}`, onClick: () => removeAlias(alias) }, h(Icon, { name: "trash" }))))),
          expanded ? h("tr", {}, h("td", { colspan: 3, class: "mapping-editor" },
            h("div", { class: "stack" },
            h("p", { class: "hint" }, inferred ? `元数据来源：${first ?? alias}。留空或选择“推导”沿用来源声明。` : "暂无可用上游，声明将在目标可用后生效。"),
            h("div", { class: "grid" },
              h("label", { class: "inline" }, "注册主协议", h(NativeSelect, { "aria-label": `${alias} 注册主协议`, value: protocolValue === undefined ? "" : String(protocolValue), onChange: (e: Event) => { writeMeta(alias, "protocol", (e.target as HTMLSelectElement).value === "" ? undefined : (e.target as HTMLSelectElement).value); refreshMain(); } },
                h("option", { value: "" }, inferred ? `推导（${inferred}）` : "推导"),
                L.PROTOCOLS.map((protocol) => h("option", { value: protocol }, protocol)))),
              h("label", { class: "inline" }, "显示名称", h(Input, { type: "text", value: typeof nameValue === "string" ? nameValue : "", placeholder: "推导", "aria-label": `${alias} 显示名称`, onInput: (e: Event) => { writeMeta(alias, "name", (e.target as HTMLInputElement).value || undefined); } })),
              boolControl(alias, "tool_call", "工具调用"), boolControl(alias, "reasoning", "推理"),
              boolControl(alias, "temperature", "温度参数"), boolControl(alias, "attachment", "附件"),
              numberControl(alias, "context", "上下文限额", "limit"), numberControl(alias, "output", "输出限额", "limit"),
              numberControl(alias, "input", "输入费用", "cost"), numberControl(alias, "output", "输出费用", "cost")),
            h("div", { class: "stack" },
              h("div", { class: "model-grid wide-chips" }, listControl(alias, "input"), listControl(alias, "output")),
              objectControl(alias, "options", "模型选项"),
              objectControl(alias, "variants", "推理档位"),
              customized ? h("div", {}, h(Button, { variant: "outline", size: "sm", onClick: () => {
                metadata[alias] = items.length ? { targets: items } : {};
                refreshMain();
              } }, "恢复推导声明")) : null)))) : null);
      });

      const addOverride = () => {
        const alias = newAlias.value.trim();
        if (!alias) return;
        const target = takeoverObject(true)!;
        const bucket = isObj(target.metadata) ? target.metadata as PageObject : (target.metadata = {});
        if (!Object.hasOwn(bucket, alias)) target.metadata = { ...bucket, [alias]: {} };
        else editingAlias.value = alias;
        newAlias.value = "";
        refreshMain();
      };

      return h("div", null,
        h(PageHead, { title: "路由管理", intro: "接管路由从所有启用的供应商推导公开模型，支持按优先级调度或按模型 ID 指定供应商。" }),
        h("details", { class: "card collapsible", open: cardOpen("routes", "接管路由"), onToggle: (e: Event) => setCardOpen("routes", "接管路由", (e.target as HTMLDetailsElement).open) },
          h("summary", {}, ...sectionHead("接管路由", "开启后只向 Magpie 注册一个供应商。每个模型均接受 Responses、Chat 和 Messages 请求，主协议只决定默认接口。")),
          h("div", { class: "card-body" }, h("div", { class: "grid" }, FieldFrame({
            label: "启用接管路由", hint: "关闭后恢复每个供应商独立注册。开启后会话优先固定到具体 key，失败时回退并在成功后改绑。",
          }, [
            h(NativeSelect, { "aria-label": "启用接管路由", value: takeover.enabled === true ? "true" : "false", onChange: (e: Event) => { takeoverObject(true)!.enabled = (e.target as HTMLSelectElement).value === "true"; touch(); } },
              h("option", { value: "true" }, "开启"),
              h("option", { value: "false" }, "关闭")),
          ]), FieldFrame({
            label: "分供应商路由", hint: "开启后公开模型 ID 为 provider-id/model-id，失败时只在指定供应商内重试和切换 key。",
          }, [
            h(NativeSelect, { "aria-label": "分供应商路由", value: takeover.perProvider === true ? "true" : "false", onChange: (e: Event) => {
              takeoverObject(true)!.perProvider = (e.target as HTMLSelectElement).value === "true";
              refreshMain();
            } }, h("option", { value: "true" }, "开启"), h("option", { value: "false" }, "关闭")),
          ])))),
        takeover.perProvider === true ? null : h("details", { class: "card collapsible", open: cardOpen("routes", "路由优先级"), onToggle: (e: Event) => setCardOpen("routes", "路由优先级", (e.target as HTMLDetailsElement).open) },
          h("summary", {}, ...sectionHead("路由优先级", "拖动或使用按钮调整启用供应商的优先级。模型由多个供应商提供时按此顺序尝试；会话已绑定的 key 优先于这里的新顺序。调整只写 takeoverRouting.order，保存后生效。")),
          h("div", { class: "card-body" },
            h("p", { class: "hint", role: "status", "aria-live": "polite" }, announcement.value),
            rows.length ? h("div", { class: "stack route-list" }, rows) : h("p", { class: "hint" }, "暂无启用的供应商。"),
            disabledIds.length ? h("p", { class: "hint" }, `已禁用并跳过：${disabledIds.join("、")}`) : null)),
        h("details", { class: "card collapsible", open: cardOpen("routes", "对外声明"), onToggle: (e: Event) => setCardOpen("routes", "对外声明", (e.target as HTMLDetailsElement).open) },
          h("summary", {}, ...sectionHead("对外声明", "设置向 Magpie 注册的供应商、模型别名和元数据。")),
          h("div", { class: "card-body" },
            h("div", { class: "grid" },
              providerField("id", "公开供应商 ID", L.DEFAULT_TAKEOVER_ID, `留空使用 ${L.DEFAULT_TAKEOVER_ID}。请使用与上游供应商不同的 ID。`),
              providerField("name", "公开供应商名称", "高级供应商")),
            h("div", { class: "alias-mappings stack" },
              h("h4", {}, "别名映射"),
              h("p", { class: "hint" }, "输入 provider/model 指定供应商，或输入 model 聚合同名模型。两种路由模式均可使用。按标签顺序尝试，首个可用目标提供默认元数据。"),
              h("div", { class: "model-toolbar add" },
                h(Input, { type: "text", placeholder: "公开模型 ID", "aria-label": "新增覆盖的公开模型别名", spellcheck: "false", value: newAlias.value, onInput: (e: Event) => { newAlias.value = (e.target as HTMLInputElement).value; }, onKeydown: (e: KeyboardEvent) => { if (!e.isComposing && e.key === "Enter") addOverride(); } }),
                h(Button, { variant: "outline", size: "sm", disabled: !newAlias.value.trim(), onClick: addOverride }, h(Icon, { name: "plus", size: 14 }), "添加映射")),
              mappings.length ? h("datalist", { id: "route-targets" }, suggestions.map(value => h("option", { value }))) : null,
              h("table", { class: "mapping-table", "aria-label": "别名映射" },
                h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "公开模型 ID"), h("th", { scope: "col" }, "映射目标"), h("th", { scope: "col" }, "操作"))),
                mappings.length ? mappings : h("tbody", {}, h("tr", {}, h("td", { colspan: 3, class: "hint" }, "暂无手动映射或覆盖。"))))))));
    };
  },
});
