// Telegram Accounts 页：应用凭据与多账号扫码登录（二维码与两步验证只在当前页面存活，不写入配置或草稿）。
import { defineComponent, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { h } from "./vnode.ts";
import { pageFetch, token, chrome, state, touch, refreshMain, dirtyNow, isObj, reopenPage, cardOpen, setCardOpen } from "./runtime.ts";
import { FieldFrame, SecretInput } from "./fields.ts";
import { PageHead } from "./components/page-shell.ts";
import { Button } from "./components/ui/button.ts";
import { Input, inputClass } from "./components/ui/input.ts";
import { cn } from "./lib/utils.ts";
import Icon from "./icons.ts";

const L = globalThis.AutocompactLogic;

type TelegramMethod = "status" | "start" | "poll" | "password" | "cancel" | "forget";
type TelegramReply = { state: "starting"; flowId?: string } | { state: "qr"; image: string; expires: number }
  | { state: "empty" | "saved" | "invalid" | "password" | "verifying" | "cancelled" | "expired" } | { state: "failed"; error: string };

async function telegramRequest(method: TelegramMethod, params: PageObject): Promise<TelegramReply> {
  const unavailable = { state: "failed", error: reopenPage } as const;
  if (!token()) return unavailable;
  try {
    const response = await pageFetch(`api/telegram/${method}`, params, { keepalive: method === "cancel" });
    if (response.status === 403 || response.status === 404) return unavailable;
    if (response.status === 410) return { state: "expired" };
    if (response.status === 409 && method === "cancel") return { state: "verifying" };
    const body = await response.json();
    if (response.ok && body.state) return body as TelegramReply;
    return typeof body.error === "string" ? { state: "failed", error: body.error } : unavailable;
  } catch { return unavailable; }
}

interface RowState {
  local: string;
  signingIn: boolean;
  notice: string;
  noticeFailed: boolean;
  panel: { kind: "qr"; image: string; expires: number } | { kind: "password" } | null;
  password: string;
  countdown: string;
}

function blankRow(): RowState {
  return { local: "", signingIn: false, notice: "", noticeFailed: false, panel: null, password: "", countdown: "" };
}

/** 每行的登录状态机（二维码、轮询、取消与清理），与 Vue 渲染状态分离。 */
class TelegramRowController {
  index: number;
  state: RowState = reactive(blankRow()) as RowState;
  version = 0;
  flowId: string | undefined;
  blocked: string | undefined;
  snapshot: "empty" | "saved" | "invalid" | undefined;
  pollTimer: ReturnType<typeof setTimeout> | undefined;
  qrTimer: ReturnType<typeof setTimeout> | undefined;
  image: string | undefined;
  constructor(index: number) { this.index = index; }

  get params() {
    const registry = isObj(state.options.telegramAccounts) ? state.options.telegramAccounts as PageObject : undefined;
    if (!registry) return undefined;
    return { id: (registry.accounts as string[])[this.index], apiId: registry.apiId, apiHash: registry.apiHash };
  }

  passwordEl: HTMLInputElement | undefined;

  clearPanel(): void {
    clearTimeout(this.qrTimer);
    this.qrTimer = undefined;
    // 提交后立即清空口令输入框内容（与旧版一致：DOM 输入框在卸载前就清空）。
    if (this.passwordEl) this.passwordEl.value = "";
    this.passwordEl = undefined;
    this.state.panel = null;
    this.state.password = "";
    this.image = undefined;
  }

  stop(): void {
    this.state.signingIn = false;
    this.version++;
    clearTimeout(this.pollTimer);
    this.clearPanel();
    if (this.flowId) void telegramRequest("cancel", { flowId: this.flowId });
    this.flowId = undefined;
  }

  idle(message = "", failed = false): void {
    this.state.signingIn = false;
    this.clearPanel();
    this.flowId = undefined;
    this.state.local = this.blocked || (this.snapshot === "saved" ? "本机已保存" : this.snapshot === "invalid" ? "本机登录无效" : this.snapshot === "empty" ? "本机未登录" : "状态未知");
    this.state.notice = message;
    this.state.noticeFailed = failed;
  }

  showQr(reply: { image: string; expires: number }): void {
    const expires = reply.expires * 1000;
    if (expires <= Date.now()) { this.clearPanel(); this.state.notice = "正在刷新二维码…"; this.state.noticeFailed = false; return; }
    if (this.image === reply.image) return;
    this.clearPanel();
    this.image = reply.image;
    this.state.panel = { kind: "qr", image: reply.image, expires };
    this.state.notice = "等待扫码";
    this.state.noticeFailed = false;
    const tick = () => {
      const left = expires - Date.now();
      if (left <= 0) { this.clearPanel(); this.state.notice = "正在刷新二维码…"; this.state.noticeFailed = false; this.state.countdown = ""; return; }
      this.state.countdown = `${Math.ceil(left / 1000)} 秒后刷新`;
      this.qrTimer = setTimeout(tick, Math.min(left, 1000));
    };
    tick();
  }

  showPassword(): void {
    if (this.state.panel?.kind === "password") return;
    this.clearPanel();
    this.state.panel = { kind: "password" };
    this.state.notice = "请输入 Telegram 两步验证密码";
    this.state.noticeFailed = false;
  }

  async request(method: TelegramMethod, params?: PageObject): Promise<void> {
    const payload = params ?? this.params;
    if (!payload) return;
    const current = ++this.version;
    clearTimeout(this.pollTimer);
    if (method === "start") {
      this.state.signingIn = true;
      this.state.notice = "正在获取二维码…";
      this.state.noticeFailed = false;
    } else if (method === "cancel" || method === "forget" || method === "status") {
      this.state.notice = "";
      this.state.noticeFailed = false;
      this.state.local = method === "cancel" ? "正在取消…" : method === "forget" ? "正在清除…" : "正在读取本机状态…";
    } else if (method === "password") {
      this.state.notice = "正在验证…";
      this.state.noticeFailed = false;
    }
    const reply = await telegramRequest(method, payload);
    if (current !== this.version) {
      if (method === "start" && reply.state === "starting" && reply.flowId) void telegramRequest("cancel", { flowId: reply.flowId });
      return;
    }
    switch (reply.state) {
      case "empty": case "saved": case "invalid":
        this.snapshot = reply.state;
        return this.idle();
      case "cancelled": return this.idle("已取消");
      case "expired": return this.idle("登录已过期，请重新扫码。", true);
      case "failed":
        if (reply.error === reopenPage) this.snapshot = undefined;
        else if (method === "password") this.stop();
        return this.idle(reply.error, true);
      case "starting":
        if (reply.flowId) this.flowId = reply.flowId;
        this.clearPanel(); this.state.notice = "正在获取二维码…"; this.state.noticeFailed = false;
        break;
      case "qr": this.showQr(reply); break;
      case "password": this.showPassword(); break;
      case "verifying":
        this.clearPanel();
        if (method === "cancel") this.state.local = "正在保存本机登录…";
        this.state.notice = "正在验证…"; this.state.noticeFailed = false;
        break;
    }
    this.pollTimer = setTimeout(() => this.request("poll", { flowId: this.flowId }), 1000);
  }

  pause(): void { if (this.state.signingIn) { this.stop(); this.idle("已取消"); } }

  update(reason: string): void {
    if (this.blocked === reason) return;
    this.stop();
    this.blocked = reason;
    this.snapshot = undefined;
    if (reason) this.idle(); else void this.request("status");
  }

  submitPassword(): void {
    if (!this.state.password) return;
    const value = this.state.password;
    this.clearPanel();
    void this.request("password", { flowId: this.flowId, password: value });
  }
}

const controllers = new Map<number, TelegramRowController>();

export default defineComponent({
  name: "TelegramPage",
  setup() {
    const tick = ref(0);
    const armedKey = ref<string | null>(null);
    const registry = () => (isObj(state.options.telegramAccounts) ? state.options.telegramAccounts as PageObject : undefined);
    const invalid = () => {
      const r = registry();
      return r !== undefined && (!isObj(r) || Object.keys(r).some((key) => !["apiId", "apiHash", "accounts", "sessions"].includes(key))
        || (r.apiId !== undefined && typeof r.apiId !== "number") || typeof r.apiHash !== "string"
        || !Array.isArray(r.accounts) || !r.accounts.length || !r.accounts.every((id) => typeof id === "string"));
    };
    const set = (path: string[], value: unknown) => { L.setPath(state.options, path, value); };

    function controller(index: number): TelegramRowController {
      let c = controllers.get(index);
      if (!c) { c = new TelegramRowController(index); controllers.set(index, c); }
      return c;
    }
    function syncControllers(): void {
      const accounts = registry()?.accounts as string[] | undefined;
      const count = Array.isArray(accounts) ? accounts.length : 0;
      for (const [index, c] of controllers) if (index >= count) { c.stop(); controllers.delete(index); }
      for (let index = 0; index < count; index++) controller(index);
    }
    function updateRows(reason: string): void {
      for (const c of controllers.values()) c.update(reason);
    }
    function unavailable(): string {
      return dirtyNow() || !chrome.revision || state.errors.some((error) => error.scope === "telegram" && error.field === "telegramAccounts")
        ? "请先保存配置" : token() ? "" : reopenPage;
    }

    // 草稿/校验变化、页面隐藏或消失时，控制行状态（与旧版 shell 行为一致）。
    watch(() => [dirtyNow(), JSON.stringify(state.errors), chrome.revision, token()], () => { updateRows(unavailable()); tick.value++; });
    watch(() => registry()?.accounts, syncControllers, { deep: true });

    function onMagpieHide() { for (const c of controllers.values()) c.pause(); }
    function onVisibility() { if (document.hidden) for (const c of controllers.values()) c.pause(); }
    function onPageHide() { for (const c of controllers.values()) c.stop(); }
    onMounted(() => {
      syncControllers();
      updateRows(unavailable());
      addEventListener("magpie-hide", onMagpieHide);
      document.addEventListener("visibilitychange", onVisibility);
      addEventListener("pagehide", onPageHide);
      const pause = () => { for (const c of controllers.values()) c.pause(); };
      const stop = () => { for (const c of controllers.values()) c.stop(); };
      globalThis.AutocompactEditor = { pauseTelegram: pause, stopTelegram: stop };
    });
    onBeforeUnmount(() => {
      for (const c of controllers.values()) c.stop();
      controllers.clear();
      removeEventListener("magpie-hide", onMagpieHide);
      document.removeEventListener("visibilitychange", onVisibility);
      removeEventListener("pagehide", onPageHide);
    });

    const armed = (key: string, action: () => void) => {
      if (armedKey.value === key) { armedKey.value = null; action(); return; }
      armedKey.value = key;
      setTimeout(() => { if (armedKey.value === key) armedKey.value = null; }, 3000);
    };

    return () => {
      void tick.value;
      const r = registry();
      const accounts = r ? r.accounts as string[] : [];
      const api = r ? h("div", { class: "stack telegram-accounts" },
        h("div", { class: "telegram-credentials" },
          h("label", { class: "inline" }, "API ID", h(Input, { type: "number", min: 1, max: 2147483647, step: 1, value: r.apiId ?? "", "aria-label": "API ID",
            onInput: (e: Event) => { const raw = (e.target as HTMLInputElement).value; delete r.sessions; set(["telegramAccounts", "apiId"], raw.trim() === "" ? undefined : Number(raw)); touch(); } })),
          h(SecretInput, { label: "API Hash", modelValue: r.apiHash ?? "", onInput: (value: string) => { delete r.sessions; set(["telegramAccounts", "apiHash"], value); touch(); } })),
        h("p", { class: "hint" }, "从 my.telegram.org 获取应用凭据。导出文件含 API Hash 和登录会话，请勿分享。账号 ID 是自定义签到引用名，不是手机号。"),
        h("p", { class: "hint" }, "改名或移除账号会清除该账号的会话，更换应用会清除所有会话。请同步更新签到引用。撤销授权请到 Telegram 设备管理。"),
        window.location?.protocol === "http:" ? h("p", { class: "hint warn" }, "当前连接未加密，请仅在可信网络中使用，建议启用 HTTPS。") : null,
        ...accounts.map((accountId, index) => {
          const c = controller(index);
          const s = c.state;
          const saved = s.local === "本机已保存";
          const login = s.signingIn
            ? h(Button, { variant: "outline", size: "sm", onClick: () => { c.clearPanel(); if (c.flowId) void c.request("cancel", { flowId: c.flowId }); else { c.stop(); c.idle("已取消"); } } }, "取消登录")
            : h(Button, { variant: "default", size: "sm", disabled: !!c.blocked || !s.local, onClick: () => void c.request("start") }, h(Icon, { name: "qr" }), saved ? "重新扫码" : "扫码登录");
          const clearLogin = !s.signingIn && (saved || s.local === "本机登录无效")
            ? h(Button, { variant: armedKey.value === `forget:${index}` ? "destructive" : "outline", size: "sm", "data-armed": armedKey.value === `forget:${index}` ? "1" : undefined,
              onClick: () => armed(`forget:${index}`, () => void c.request("forget")) }, armedKey.value === `forget:${index}` ? "再点一次确认" : "清除本机登录") : null;
          const panel = s.panel?.kind === "qr"
            ? [h("img", { src: s.panel.image, alt: "Telegram 登录二维码", width: 240, height: 240 }),
              h("div", { class: "stack" }, h("strong", {}, "Telegram → 设置 → 设备 → 连接桌面设备"), h("p", { class: "qr-steps" }, "用手机扫描二维码，仅授权你信任的服务进程。"),
                h("span", { class: "telegram-countdown" }, s.countdown))]
            : s.panel?.kind === "password" ? [
              h("label", { class: "inline grow" }, "两步验证密码", h("input", { class: cn(inputClass, "password-input"), type: "password", autocomplete: "off", spellcheck: "false", "aria-label": "两步验证密码", value: s.password,
                ref: (el: Element | null) => { if (el) c.passwordEl = el as HTMLInputElement; },
                onInput: (e: Event) => { s.password = (e.target as HTMLInputElement).value; tick.value++; },
                onKeydown: (e: KeyboardEvent) => { if (e.key === "Enter") { e.preventDefault(); c.submitPassword(); tick.value++; } } })),
              h(Button, { disabled: !s.password, onClick: () => { c.submitPassword(); tick.value++; } }, "提交密码"),
            ] : [];
          return h("div", { class: "model account telegram-account", key: index },
            h("div", { class: "telegram-account-head" },
              h("label", { class: "inline grow" }, "账号 ID", h(Input, { type: "text", value: accountId, "aria-label": `Telegram 账号 ${index + 1} ID`, placeholder: "personal", autocomplete: "off", spellcheck: "false",
                onInput: (e: Event) => { if (isObj(r.sessions)) delete r.sessions[accountId]; (r.accounts as string[])[index] = (e.target as HTMLInputElement).value; touch(); } })),
              h("span", { class: `telegram-status ${saved ? "saved" : s.local === "本机登录无效" ? "invalid" : ""}`, "aria-live": "polite" }, s.local)),
            h("div", { class: "telegram-account-actions" },
              login, clearLogin,
              h(Button, { variant: armedKey.value === `remove:${index}` ? "destructive" : "outline", size: "sm", class: "delete-button", "data-armed": armedKey.value === `remove:${index}` ? "1" : undefined,
                onClick: () => armed(`remove:${index}`, () => {
                  const nextAccounts = [...accounts]; nextAccounts.splice(index, 1);
                  if (isObj(r.sessions)) delete r.sessions[accountId];
                  if (!nextAccounts.length) set(["telegramAccounts"], undefined);
                  else set(["telegramAccounts", "accounts"], nextAccounts);
                  refreshMain();
                }) }, armedKey.value === `remove:${index}` ? "再点一次确认" : "移除账号")),
            h("p", { class: `telegram-notice${s.noticeFailed ? " error-text" : ""}`, "aria-live": "polite" }, s.notice),
            h("div", { class: "telegram-login" }, panel));
        }),
        h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { (r.accounts as string[]).push(""); refreshMain(); touch(); } }, h(Icon, { name: "plus" }), "添加 Telegram 账号")) : h(Button, { variant: "ghost", size: "sm", class: "add-button", onClick: () => { set(["telegramAccounts"], { apiHash: "", accounts: [""] }); refreshMain(); touch(); } }, h(Icon, { name: "plus" }), "添加 Telegram 账号");

      const reset = () => { set(["telegramAccounts"], undefined); refreshMain(); touch(); };
      const body = invalid()
        ? h("p", { class: "hint warn" }, "配置结构无效。请导入修正后的配置文件，或重置后重新添加。")
        : api;
      return h("div", null,
        h(PageHead, { title: "Telegram 账号", intro: "供支持 Telegram 的预设和自定义签到使用的个人账号。所有账号共用一套应用凭据，扫码后会话自动写入配置，随配置导入和导出。" }),
        h("details", { class: "card collapsible", open: cardOpen("telegram", "应用配置", invalid()), onToggle: (e: Event) => setCardOpen("telegram", "应用配置", (e.target as HTMLDetailsElement).open) },
          h("summary", {},
            h("span", { class: "section-chevron", "aria-hidden": "true" }, h(Icon, { name: "chevron-right", size: 15 })),
            h("div", { class: "card-title-block" },
              h("h3", {}, "应用配置"),
              h("p", { class: "card-desc" }, "从 my.telegram.org 获取应用凭据。代理使用服务进程的 ALL_PROXY、HTTPS_PROXY 或 HTTP_PROXY 设置（按此顺序）；修改后需重启服务。"))),
          h("div", { class: "card-body" },
            FieldFrame({ label: "应用凭据与账号", wide: true, own: invalid(), reset }, [body]))));
    };
  },
});
