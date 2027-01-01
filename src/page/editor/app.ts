// 配置页外壳：顶栏、侧边栏与主视图切换。页面状态与保存/校验/重启等在 runtime.ts；
// 各视图（概览、请求记录、表单等）是独立组件，按选中项渲染。
import { computed, defineComponent, onBeforeUnmount, onMounted, ref, type VNode } from "vue";
import { h } from "./vnode.ts";
import {
  touch, errorsFor, chrome, state, select, dirtyNow, refreshMain, save, revert, migrateAndSave, restartService,
  initialize, listFor, navCount, isObj,
  type Selection,
} from "./runtime.ts";
import Overview from "./overview.ts";
import Requests from "./requests.ts";
import Routes from "./routes.ts";
import Telegram from "./telegram.ts";
import Transfer from "./json.ts";
import EntryList from "./entries.ts";
import Icon, { type IconName } from "./icons.ts";
import { cn } from "./lib/utils.ts";
import { Button } from "./components/ui/button.ts";
import { Badge } from "./components/ui/badge.ts";
import { Alert, AlertDescription, AlertTitle } from "./components/ui/alert.ts";

import { FieldFrame, resetField } from "./fields.ts";
import { Input } from "./components/ui/input.ts";
import { PageHead } from "./components/page-shell.ts";

function GlobalSettings() {
  const path = ["catalogCacheHours"];
  const set = (keys: string[], value: unknown) => globalThis.AutocompactLogic.setPath(state.options, keys, value);
  const hours = state.options.catalogCacheHours;
  const historyHours = state.options.requestHistoryHours;
  return h("div", null,
    h(PageHead, { title: "全局设置", intro: "所有供应商共用。" }),
    h("section", { class: "card" },
      h("div", { class: "card-body" },
        FieldFrame({
          label: "Pi 模型目录（小时）", own: hours !== undefined, reset: () => resetField(set, path),
          hint: "目录缓存有效期默认 24 小时。查询时先返回过期快照，再后台刷新。0 关闭缓存。",
          error: errorsFor("settings").find(error => error.field === "catalogCacheHours")?.message,
        }, [h(Input, { type: "number", min: 0, max: 8760, step: 1, placeholder: "默认：24", value: hours ?? "",
          onInput: (event: Event) => {
            const raw = (event.target as HTMLInputElement).value;
            set(path, raw === "" ? undefined : Number(raw));
            touch();
          } })]),
        FieldFrame({
          label: "请求记录保留时长（小时）", own: historyHours !== undefined,
          reset: () => resetField(set, ["requestHistoryHours"]),
          hint: "默认保留最近 1 小时的成功与失败请求详情，超出的记录自动清理。范围为 1–8760 小时。",
          error: errorsFor("settings").find(error => error.field === "requestHistoryHours")?.message,
        }, [h(Input, { type: "number", min: 1, max: 8760, step: 1, placeholder: "默认：1", value: historyHours ?? "",
          onInput: (event: Event) => {
            const raw = (event.target as HTMLInputElement).value;
            set(["requestHistoryHours"], raw === "" ? undefined : Number(raw));
            touch();
          } })]))));
}

function brandMark(): VNode {
  return h("svg", { viewBox: "0 0 64 64", fill: "none", "aria-hidden": "true", focusable: "false" },
    h("rect", { x: "4", y: "4", width: "56", height: "56", rx: "14", fill: "#2B2420" }),
    h("rect", { x: "4.75", y: "4.75", width: "54.5", height: "54.5", rx: "13.25", stroke: "#1C1712", "stroke-width": "1.5" }),
    h("path", { d: "M14 48L28 34L32 38L18 50C16.5 51.2 14.2 50.5 14 48Z", fill: "#C96442" }),
    h("path", { d: "M17 51L30 37L33 40L21 52C19.5 53 17.5 52.5 17 51Z", fill: "#E6AD8E", opacity: "0.85" }),
    h("path", { d: "M24 38C24 28 31 20 41 18L47 16L45 21C47 23 47 27 44 31C40 36 33 40 24 38Z", fill: "#FBF4EB" }),
    h("path", { d: "M35 20C37.5 16.5 41.5 15 45.5 16.5L51 18.5L46.5 21C45.5 24 42.5 26 39 26C36.5 26 34.5 23.5 35 20Z", fill: "#2B2420", stroke: "#FBF4EB", "stroke-width": "1.5", "stroke-linejoin": "round" }),
    h("path", { d: "M25 37C27 29 33 24 40 24C38 29 33 35 25 37Z", fill: "#4A4136" }),
    h("circle", { cx: "43.5", cy: "19", r: "1.2", fill: "#F0B596" }),
    h("circle", { cx: "17", cy: "17", r: "6", fill: "#A8502F" }),
    h("path", { d: "M17 13.5L17.9 16.1L20.5 17L17.9 17.9L17 20.5L16.1 17.9L13.5 17L16.1 16.1Z", fill: "#FFFFFF" }));
}

export default defineComponent({
  name: "EditorShell",
  setup() {
    const ready = ref(false);
    const initError = ref("");
    const navOpen = ref(false);

    onMounted(async () => {
      const loaded = await initialize();
      if (!loaded) { initError.value = chrome.statusText; ready.value = true; return; }
      state.sel = { kind: "overview" };
      refreshMain();
      ready.value = true;
      addEventListener("keydown", onKeydown);
      addEventListener("beforeunload", onBeforeUnload);
      addEventListener("magpie-hide", onMagpieHide);
      document.addEventListener("visibilitychange", onVisibility);
      addEventListener("pagehide", onPageHide);
      addEventListener("pageshow", onPageShow);
    });

    const saveDisabled = computed(() => !chrome.revision || chrome.saving || (!dirtyNow() && !chrome.pendingSync));
    const revertDisabled = computed(() => !chrome.revision || !dirtyNow());
    const migrateHidden = computed(() => !globalThis.AutocompactLogic.hasLegacyCheckinCredentials(state.options));
    const migrateDisabled = computed(() => !chrome.revision || chrome.saving || migrateHidden.value);
    const restartDisabled = computed(() => !chrome.revision || chrome.saving);
    const saveLabel = computed(() => (chrome.pendingSync ? "重试宿主同步" : "保存"));
    const saveState = computed<{ text: string; cls: string } | null>(() => {
      if (!chrome.revision) return null;
      if (chrome.saving) return { text: "保存中", cls: "saving" };
      if (chrome.pendingSync) return { text: "待同步", cls: "pending" };
      return dirtyNow() ? { text: "未保存", cls: "" } : null;
    });

    function onKeydown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === "s") {
        event.preventDefault();
        if (!saveDisabled.value) void save();
      } else if (event.key === "Escape" && navOpen.value) navOpen.value = false;
    }
    function onBeforeUnload(event: BeforeUnloadEvent) {
      if (dirtyNow()) { event.preventDefault(); event.returnValue = ""; }
    }
    function onMagpieHide() { globalThis.AutocompactEditor?.pauseTelegram?.(); }
    function onVisibility() { if (document.hidden) globalThis.AutocompactEditor?.pauseTelegram?.(); }
    function onPageHide() { globalThis.AutocompactEditor?.stopTelegram?.(); }
    function onPageShow(event: PageTransitionEvent) { if (event.persisted) refreshMain(); }
    onBeforeUnmount(() => {
      removeEventListener("keydown", onKeydown);
      removeEventListener("beforeunload", onBeforeUnload);
      removeEventListener("magpie-hide", onMagpieHide);
      document.removeEventListener("visibilitychange", onVisibility);
      removeEventListener("pagehide", onPageHide);
      removeEventListener("pageshow", onPageShow);
    });

    function go(sel: Selection) {
      navOpen.value = false;
      select(sel);
    }

    return () => {
      const topbar = h("header", { class: "topbar" },
        h("div", { class: "topbar-main" },
          h(Button, {
            variant: "ghost", size: "icon-sm", class: "nav-toggle",
            "aria-label": navOpen.value ? "关闭配置导航" : "打开配置导航", "aria-expanded": String(navOpen.value),
            onClick: () => { navOpen.value = !navOpen.value; },
          }, h(Icon, { name: "menu" })),
          h("div", { class: "brand" }, h("span", { class: "brand-mark" }, brandMark()), h("h1", {}, "高级供应商"))),
        h("div", { class: "top-actions" },
          saveState.value ? h(Badge, { variant: "outline", class: cn("save-state", saveState.value.cls) }, saveState.value.text) : null,
          h(Button, { id: "restart", variant: "ghost", size: "sm", disabled: restartDisabled.value, title: "重启独立服务", onClick: () => void restartService() },
            h(Icon, { name: "rotate-cw" }), h("span", { class: "action-text" }, "重启服务")),
          h(Button, { id: "migrate", variant: "outline", size: "sm", hidden: migrateHidden.value, disabled: migrateDisabled.value, onClick: () => void migrateAndSave() },
            h(Icon, { name: "shield" }), h("span", { class: "action-text" }, "迁移签到并保存")),
          h(Button, { id: "revert", variant: "ghost", size: "sm", disabled: revertDisabled.value, title: "还原未保存更改", onClick: () => revert() },
            h(Icon, { name: "rotate-ccw" }), h("span", { class: "action-text" }, "还原")),
          h(Button, { id: "save", variant: "default", size: "sm", disabled: saveDisabled.value, title: "保存配置（Ctrl+S）", onClick: () => void save() },
            h(Icon, { name: chrome.saving ? "loader" : "save", class: chrome.saving ? "spin" : undefined }), h("span", { class: "action-text" }, saveLabel.value))));
      const status = h("div", { class: "status-host" },
        h("output", { id: "status", role: "status", "aria-live": "polite", class: cn("status-message", chrome.statusClass) }, chrome.statusText));
      if (!ready.value) {
        return [topbar, status, h("div", { class: "layout" }, h("main", { class: "content" },
          initError.value ? h(Alert, { variant: "destructive" }, h(Icon, { name: "alert" }), h(AlertTitle, {}, "读取配置失败"), h(AlertDescription, {}, initError.value))
            : h("div", { class: "loading-state" }, h("span", { class: "spinner", "aria-hidden": "true" }), "正在读取配置…")))];
      }
      const page = state.sel.kind === "defaultTemplate" ? { kind: "templates" } : "name" in state.sel ? listFor(state.sel.kind) : state.sel;
      const navItem = (sel: Selection, label: string, extra: { icon: IconName; tag?: string }) => {
        const count = navCount(sel);
        return h(Button, {
          variant: "ghost", size: "sm", class: cn("nav-item", page.kind === sel.kind && "active"), onClick: () => go(sel),
        },
          h(Icon, { name: extra.icon, size: 15 }),
          h("span", { class: "nav-label" }, label),
          extra.tag ? h(Badge, { variant: "secondary", class: "nav-tag" }, extra.tag) : null,
          count ? h(Badge, { variant: "destructive", class: "nav-count", title: `${count} 个问题` }, String(count)) : null);
      };
      const sidebar = h("nav", { class: cn("sidebar", navOpen.value && "open"), "aria-label": "配置导航" },
        navItem({ kind: "overview" }, "概览", { icon: "dashboard" }),
        navItem({ kind: "requests" }, "请求记录", { icon: "activity" }),
        navItem({ kind: "providers" }, "供应商", { icon: "server" }),
        navItem({ kind: "templates" }, "模板", { icon: "copy" }),
        navItem({ kind: "settings" }, "全局设置", { icon: "settings" }),
        navItem({ kind: "routes" }, "路由管理", { icon: "route" }),
        navItem({ kind: "telegram" }, "Telegram 账号", { icon: "send", tag: isObj(state.options.telegramAccounts) ? "已配置" : undefined }),
        navItem({ kind: "transfer" }, "导入/导出", { icon: "braces" }));
      let main: VNode;
      if (!chrome.revision) {
        main = h("div", { class: "init-failure" },
          h(Alert, { variant: "destructive" },
            h(Icon, { name: "alert" }),
            h(AlertTitle, {}, "无法读取配置"),
            h(AlertDescription, {}, initError.value || chrome.statusText || "正在读取配置…")),
          h("div", { class: "actions" },
            h(Button, { variant: "outline", size: "sm", onClick: () => location.reload() }, "刷新页面")));
      } else if (state.sel.kind === "overview") {
        main = h(Overview);
      } else if (state.sel.kind === "requests") {
        main = h(Requests);
      } else if (state.sel.kind === "settings") {
        main = h(GlobalSettings);
      } else if (state.sel.kind === "routes") {
        main = h(Routes);
      } else if (state.sel.kind === "telegram") {
        main = h(Telegram);
      } else if (state.sel.kind === "transfer") {
        main = h(Transfer);
      } else {
        main = h(EntryList, {
          kind: page.kind === "providers" ? "provider" : "template",
          selection: "name" in state.sel || state.sel.kind === "defaultTemplate" ? state.sel : undefined,
          saveDisabled: saveDisabled.value, saveLabel: saveLabel.value,
        });
      }
      return [topbar, status, h("div", { class: "layout" }, sidebar, h("main", { class: "content" }, [main]))];
    };
  },
});
