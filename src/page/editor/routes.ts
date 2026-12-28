// 路由管理页：接管路由开关、供应商优先级拖动与公开模型声明覆盖。
import { computed, defineComponent, ref, type VNode } from "vue";
import { h } from "./vnode.ts";
import { state, chrome, touch, refreshMain, isObj, showStatus, cardOpen, setCardOpen } from "./runtime.ts";
import Icon from "./icons.ts";
import { FieldFrame } from "./fields.ts";
import { PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import { Input } from "./components/ui/input.ts";
import { Textarea } from "./components/ui/textarea.ts";
import { NativeSelect } from "./components/ui/native-select.ts";

const L = globalThis.AutocompactLogic;

function takeoverObject(create = false): PageObject | undefined {
  if (!create) return isObj(state.options.global) && isObj(state.options.global.takeoverRouting) ? state.options.global.takeoverRouting : undefined;
  state.options.global ??= {};
  if (!isObj(state.options.global.takeoverRouting)) state.options.global.takeoverRouting = {};
  return state.options.global.takeoverRouting;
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
    const draggingId = ref<string | null>(null);
    const dragOverId = ref<string | null>(null);
    let drag: { id: string; from: number; row: HTMLElement; pointerId: number } | undefined;

    const derived = computed(() => {
      const taken = takeoverObject() ?? {};
      const providers = isObj(state.options.providers) ? state.options.providers : {};
      const enabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled !== false).map(([id]) => id);
      const result = L.takeoverDerived(state.options, chrome.discoveredCatalog);
      const disabledIds = Object.entries(providers).filter(([, cfg]) => isObj(cfg) && cfg.enabled === false).map(([id]) => id);
      const order = taken.perProvider === true ? [] : L.effectiveRouteOrder(taken.order, enabledIds);
      return { derived: result, order, disabledIds, enabledIds, providers };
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
    function resetMeta(alias: string): void {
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
    function listControl(alias: string, key: "input" | "output", label: string): VNode {
      const parent = readMeta(alias, "modalities");
      const value = isObj(parent) && Array.isArray((parent as PageObject)[key]) ? ((parent as PageObject)[key] as string[]).join(", ") : "";
      return h("label", { class: "inline" }, label, h(Input, { type: "text", value, placeholder: "推导", "aria-label": `${alias} ${label}`, onChange: (e: Event) => {
        const items = (e.target as HTMLInputElement).value.split(",").map((item) => item.trim()).filter(Boolean);
        writeModalities(alias, key, items);
        refreshMain();
      } }));
    }
    function jsonControl(alias: string, key: "options" | "variants"): VNode {
      const value = readMeta(alias, key);
      return h(Textarea, { rows: 3, spellcheck: "false", placeholder: "推导；留空清除", "aria-label": `${alias} ${key}`, value: value === undefined ? "" : JSON.stringify(value, null, 2), onChange: (e: Event) => {
        const target = e.target as HTMLTextAreaElement;
        const raw = target.value.trim();
        if (!raw) { writeMeta(alias, key, undefined); return; }
        try {
          const parsed = JSON.parse(raw);
          if (!isObj(parsed)) throw new Error("必须是对象");
          writeMeta(alias, key, parsed);
        } catch (error) { showStatus(`${alias}.${key}：${(error as Error).message}`, "error"); target.value = value === undefined ? "" : JSON.stringify(value, null, 2); }
      } });
    }

    return () => {
      const takeover = takeoverObject() ?? {};
      const { derived: derivedMap, order, disabledIds, providers } = derived.value;
      const providerMeta = isObj(takeover.provider) ? takeover.provider as PageObject : {};
      const metadata = isObj(takeover.metadata) ? takeover.metadata as PageObject : {};
      const aliases = [...new Set([...Object.keys(derivedMap), ...Object.keys(metadata)])].sort();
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
            h("p", { class: "hint" }, `协议 ${typeof cfg.protocol === "string" ? cfg.protocol : "responses"}；公开模型 ${models.length ? models.join("、") : "暂无"}${shared.length ? `；重叠：${shared.join("、")}` : ""}`)),
          h("div", { class: "route-actions" },
            h(Button, { variant: "ghost", size: "icon-sm", title: "提高优先级", "aria-label": `提高 ${id} 的优先级`, disabled: index === 0, onClick: () => moveRoute(index, index - 1) }, h(Icon, { name: "up" })),
            h(Button, { variant: "ghost", size: "icon-sm", title: "降低优先级", "aria-label": `降低 ${id} 的优先级`, disabled: index === order.length - 1, onClick: () => moveRoute(index, index + 1) }, h(Icon, { name: "down" }))));
      });

      const cards = aliases.map((alias) => {
        const candidates = derivedMap[alias];
        const override = metadata[alias];
        const effectiveProtocol = readMeta(alias, "protocol") ?? candidates?.protocols[0] ?? "responses";
        const protocolValue = readMeta(alias, "protocol");
        const nameValue = readMeta(alias, "name");
        const status = candidates
          ? `由 ${candidates.providers.join(" → ")} 提供 · 对外协议 ${effectiveProtocol}${candidates.protocols.length > 1 ? `（上游协议：${candidates.protocols.join("、")}）` : ""}`
          : "暂不生效：当前没有供应商提供这个别名";
        return h("details", { class: "override-card", open: isObj(override) },
          h("summary", {}, h("strong", {}, alias), h("span", { class: "hint" }, `· ${candidates ? (override ? "已覆盖声明" : "推导声明") : "暂不生效"}`)),
          h("div", { class: "override-card-body" },
            h("p", { class: "hint" }, status),
            h("div", { class: "grid" },
              h("label", { class: "inline" }, "对外协议", h(NativeSelect, { "aria-label": `${alias} 对外协议`, value: protocolValue === undefined ? "" : String(protocolValue), onChange: (e: Event) => { writeMeta(alias, "protocol", (e.target as HTMLSelectElement).value === "" ? undefined : (e.target as HTMLSelectElement).value); refreshMain(); } },
                h("option", { value: "" }, `推导（${candidates?.protocols[0] ?? "responses"}）`),
                L.PROTOCOLS.map((protocol) => h("option", { value: protocol }, protocol)))),
              h("label", { class: "inline" }, "显示名称", h(Input, { type: "text", value: typeof nameValue === "string" ? nameValue : "", placeholder: "推导", "aria-label": `${alias} 显示名称`, onInput: (e: Event) => { writeMeta(alias, "name", (e.target as HTMLInputElement).value || undefined); } })),
              boolControl(alias, "tool_call", "工具调用"), boolControl(alias, "reasoning", "推理"),
              boolControl(alias, "temperature", "温度参数"), boolControl(alias, "attachment", "附件"),
              numberControl(alias, "context", "上下文限额", "limit"), numberControl(alias, "output", "输出限额", "limit"),
              listControl(alias, "input", "输入模态"), listControl(alias, "output", "输出模态"),
              numberControl(alias, "input", "输入费用", "cost"), numberControl(alias, "output", "输出费用", "cost")),
            h("div", { class: "stack" },
              h("label", { class: "inline" }, "options", jsonControl(alias, "options")),
              h("label", { class: "inline" }, "variants", jsonControl(alias, "variants")),
              isObj(override) ? h("div", {}, h(Button, { variant: "outline", size: "sm", onClick: () => resetMeta(alias) }, "恢复推导声明")) : null)));
      });

      const addOverride = () => {
        const alias = newAlias.value.trim();
        if (!alias) return;
        const target = takeoverObject(true)!;
        const bucket = isObj(target.metadata) ? target.metadata as PageObject : (target.metadata = {});
        if (!isObj(bucket[alias])) bucket[alias] = {};
        newAlias.value = "";
        refreshMain();
      };

      return h("div", null,
        h(PageHead, { title: "路由管理", intro: "接管路由从所有启用的供应商推导公开模型，支持按优先级调度或按模型 ID 指定供应商。" }),
        h("details", { class: "card collapsible", open: cardOpen("global", "接管路由"), onToggle: (e: Event) => setCardOpen("global", "接管路由", (e.target as HTMLDetailsElement).open) },
          h("summary", {}, ...sectionHead("接管路由", "开启后只向 Magpie 注册固定 ID 为 advanced-provider 的一个供应商。")),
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
        takeover.perProvider === true ? null : h("details", { class: "card collapsible", open: cardOpen("global", "路由优先级"), onToggle: (e: Event) => setCardOpen("global", "路由优先级", (e.target as HTMLDetailsElement).open) },
          h("summary", {}, ...sectionHead("路由优先级", "拖动或使用按钮调整启用供应商的优先级。模型由多个供应商提供时按此顺序尝试；会话已绑定的 key 优先于这里的新顺序。调整只写 global.takeoverRouting.order，保存后生效。")),
          h("div", { class: "card-body" },
            h("p", { class: "hint", role: "status", "aria-live": "polite" }, announcement.value),
            rows.length ? h("div", { class: "stack route-list" }, rows) : h("p", { class: "hint" }, "暂无启用的供应商。"),
            disabledIds.length ? h("p", { class: "hint" }, `已禁用并跳过：${disabledIds.join("、")}`) : null)),
        h("details", { class: "card collapsible", open: cardOpen("global", "对外声明"), onToggle: (e: Event) => setCardOpen("global", "对外声明", (e.target as HTMLDetailsElement).open) },
          h("summary", {}, ...sectionHead("对外声明", "按完整公开模型 ID 覆盖向 Magpie 声明的元数据。留空或选择“推导”使用首个候选上游的声明。没有候选上游的覆盖会保留但暂不生效。")),
          h("div", { class: "card-body" },
            h("div", { class: "grid" }, FieldFrame({ label: "公开供应商名称" }, [
              h(Input, { type: "text", value: typeof providerMeta.name === "string" ? providerMeta.name : "", placeholder: "高级供应商", "aria-label": "公开供应商名称",
                onInput: (e: Event) => {
                  const target = takeoverObject(true)!;
                  const provider = isObj(target.provider) ? target.provider as PageObject : (target.provider = {});
                  const value = (e.target as HTMLInputElement).value;
                  if (value === "") delete provider.name; else provider.name = value;
                  if (!Object.keys(provider).length) delete target.provider;
                  touch();
                } })])),
            h("div", { class: "model-toolbar" },
              h(Input, { type: "text", placeholder: "公开模型别名", "aria-label": "新增覆盖的公开模型别名", spellcheck: "false", value: newAlias.value, onInput: (e: Event) => { newAlias.value = (e.target as HTMLInputElement).value; }, onKeydown: (e: KeyboardEvent) => { if (e.key === "Enter") addOverride(); } }),
              h(Button, { variant: "outline", size: "sm", onClick: addOverride }, "添加或编辑别名覆盖")),
            cards.length ? h("div", { class: "stack" }, cards) : h("p", { class: "hint" }, "暂无已知模型别名；仍可先添加覆盖，等上游提供该别名后生效。"))));
    };
  },
});
