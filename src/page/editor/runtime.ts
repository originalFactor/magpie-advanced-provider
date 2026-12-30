// 配置页编辑器的运行时：令牌与 API、页面状态、校验与保存、侧边栏操作与宿主同步。
// 纯逻辑（合并、校验、编解码）由 src/page/logic.ts 提供；本模块只管理页面状态与副作用。
import type { OverviewRange } from "../../lib/service-contract.ts";
import { reactive } from "vue";

// ---------- 请求与令牌 ----------
export const reopenPage = "配置页已失效，请刷新页面";
export const connectionError = "无法连接配置服务，请刷新页面";

let pageToken: string | undefined = (document.querySelector?.<HTMLMetaElement>('meta[name="page-token"]')?.content) || undefined;

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function fetchPageToken(): Promise<string | undefined> {
  try {
    const response = await fetch("index.html", { credentials: "omit", redirect: "error", cache: "no-store" });
    if (!response.ok) { await response.body?.cancel(); return undefined; }
    const html = await response.text();
    return /<meta\b[^>]*\bname="page-token"[^>]*\bcontent="([^"]*)"/.exec(html)?.[1] || undefined;
  } catch { return undefined; }
}

async function refreshPageToken(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const next = await fetchPageToken();
    if (next) { pageToken = next; return; }
    if (attempt < 2) await delay(150);
  }
}

export function token(): string | undefined {
  return pageToken;
}

// 主动重启后等待新服务发布新页面令牌，最多 20 秒。
async function waitForService(): Promise<boolean> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const next = await fetchPageToken();
    if (next && next !== pageToken) { pageToken = next; return true; }
    if (Date.now() >= deadline) return false;
    await delay(150);
  }
}

export async function pageFetch(path: string, body: unknown, options: { keepalive?: boolean } = {}): Promise<Response> {
  const send = () => fetch(path, {
    method: "POST", credentials: "omit", redirect: "error", ...(options.keepalive ? { keepalive: true } : {}),
    headers: { "Content-Type": "application/json", "X-Page-Token": pageToken ?? "" }, body: JSON.stringify(body),
  });
  const response = await send();
  if (response.status !== 403) return response;
  let error: unknown;
  try { error = (await response.clone().json())?.error; } catch { error = undefined; }
  if (error !== reopenPage) return response;
  await refreshPageToken();
  return send();
}

/** 由配置页服务从内置 Windows 桌面 Chrome 版本列表生成 UA。 */
export async function generateWafUserAgent(): Promise<string> {
  let response: Response;
  let reply: unknown;
  try { response = await pageFetch("api/checkin/user-agent", {}); reply = await response.json(); }
  catch { throw new Error(connectionError); }
  if (!response.ok) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : connectionError);
  if (!isObj(reply) || typeof reply.userAgent !== "string" || !reply.userAgent) throw new Error(connectionError);
  return reply.userAgent;
}

export async function exportJson(): Promise<{ options: PageObject; warnings: string[] }> {
  if (!pageToken) await refreshPageToken();
  if (!pageToken) throw new Error(reopenPage);
  let response: Response;
  let reply: unknown;
  try { response = await pageFetch("api/config/export", {}); reply = await response.json(); }
  catch { throw new Error(connectionError); }
  if (!response.ok) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : connectionError);
  if (!isObj(reply) || !isObj(reply.options) || !Array.isArray(reply.warnings)
    || reply.warnings.some((warning) => typeof warning !== "string")) throw new Error(connectionError);
  return { options: reply.options, warnings: reply.warnings };
}

export async function configRequest(
  action: "get" | "set", body: PageObject,
): Promise<{ options: PageObject; revision: string; registrationChanged: boolean; cardLayout: Record<EntryKind, boolean>; overviewRange: OverviewRange }> {
  if (!pageToken) await refreshPageToken();
  if (!pageToken) throw new Error(reopenPage);
  let response: Response;
  let reply: unknown;
  try {
    response = await pageFetch(`api/config/${action}`, body);
    reply = await response.json();
  } catch { throw new Error(connectionError); }
  if (!response.ok) throw new Error(isObj(reply) && typeof reply.error === "string" ? reply.error : connectionError);
  if (!isObj(reply) || !isObj(reply.options) || typeof reply.revision !== "string" || !reply.revision) throw new Error(connectionError);
  if (action === "set" && typeof reply.registrationChanged !== "boolean") throw new Error(connectionError);
  return {
    options: reply.options, revision: reply.revision, registrationChanged: reply.registrationChanged === true,
    overviewRange: reply.overviewRange === "24h" || reply.overviewRange === "7d" ? reply.overviewRange : "30d",
    cardLayout: { provider: reply.cardLayout?.provider === true, template: reply.cardLayout?.template === true },
  };
}

// ---------- 逻辑与状态 ----------
const L = globalThis.AutocompactLogic;

export type Selection =
  | { kind: "providers" }
  | { kind: "templates" }
  | { kind: "overview" }
  | { kind: "failures" }
  | { kind: "defaultTemplate" }
  | { kind: "settings" }
  | { kind: "routes" }
  | { kind: "telegram" }
  | { kind: "transfer" }
  | { kind: "template"; name: string }
  | { kind: "provider"; name: string };
export type FormSelection = { kind: "defaultTemplate" } | { kind: "template"; name: string } | { kind: "provider"; name: string };
export type EntryKind = "provider" | "template";
export type Scope = "defaultTemplate" | "settings" | "telegram" | "routes" | "root" | `template:${string}` | `provider:${string}`;
export interface ValidationError { scope: Scope; field: string; message: string }

export interface PageState {
  options: PageObject;
  saved: string;
  sel: Selection;
  errors: ValidationError[];
  open: Map<string, boolean>;
  /** 每个 scope 下当前展开的单个卡片标题（手风琴：同一 scope 同时最多一张展开）。 */
  activeSection: Map<string, string>;
}

export const state: PageState = reactive({
  options: { providers: {} } as PageObject,
  saved: "",
  sel: { kind: "overview" } as Selection,
  errors: [] as ValidationError[],
  open: new Map<string, boolean>(),
  activeSection: new Map<string, string>(),
});

/** 卡片手风琴：同一 scope 下展开新卡片会自动收起其余卡片；错误始终强制展开。 */
export function cardOpen(scope: Scope, title: string, forceOpen = false): boolean {
  return forceOpen || state.activeSection.get(scope) === title;
}
export function setCardOpen(scope: Scope, title: string, open: boolean): void {
  if (open) state.activeSection.set(scope, title);
  else if (state.activeSection.get(scope) === title) state.activeSection.delete(scope);
}

export const chrome = reactive({
  statusText: "",
  statusClass: "",
  revision: undefined as string | undefined,
  saving: false,
  pendingSync: false,
  renderVersion: 0,
  overviewRange: "30d" as OverviewRange,
  cardLayout: { provider: false, template: false },
  discoveredCatalog: {} as Record<string, string[]>,
  modelCounts: Object.create(null) as Record<string, number | undefined>,
});

let layoutWrite = Promise.resolve();

export function setCardLayout(kind: EntryKind, cards: boolean): void {
  if (chrome.cardLayout[kind] === cards) return;
  chrome.cardLayout[kind] = cards;
  saveLayout({ kind, cards });
}

export function setOverviewRange(overviewRange: OverviewRange): void {
  if (chrome.overviewRange === overviewRange) return;
  chrome.overviewRange = overviewRange;
  saveLayout({ overviewRange });
}

function saveLayout(change: { kind: EntryKind; cards: boolean } | { overviewRange: OverviewRange }): void {
  layoutWrite = layoutWrite.then(async () => {
    const response = await pageFetch("api/config/layout", change, { keepalive: true });
    if (!response.ok) throw new Error();
  }).catch(() => {
    showStatus("页面偏好保存失败，请重新选择。", "error");
  });
}

const portWarning = "pagePort 仅用于启动服务和连接插件，未写入私有配置。";

export function showStatus(message: string, kind = ""): void {
  chrome.statusText = message;
  chrome.statusClass = kind;
}

export function isObj(value: unknown): value is PageObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function scopeOf(sel: Selection): Scope {
  if (sel.kind === "defaultTemplate" || sel.kind === "settings" || sel.kind === "routes" || sel.kind === "telegram") return sel.kind;
  if (sel.kind === "template") return `template:${sel.name}`;
  if (sel.kind === "provider") return `provider:${sel.name}`;
  return "root";
}

export function layerOf(sel: Selection): PageObject | undefined {
  const o = state.options;
  if (sel.kind === "defaultTemplate") return (o.defaultTemplate ??= {});
  if (sel.kind === "template") return o.templates?.[sel.name] as PageObject | undefined;
  if (sel.kind === "provider") return o.providers?.[sel.name] as PageObject | undefined;
  return undefined;
}

export function errorsFor(scope: Scope): ValidationError[] {
  return state.errors.filter((e) => e.scope === scope);
}

export function ensureSelection(): void {
  const { kind } = state.sel;
  if ((kind === "provider" || kind === "template") && !layerOf(state.sel)) state.sel = listFor(kind);
}

export function touch(): void {
  state.errors = L.validateAll(state.options);
  if (!dirtyNow() && !chrome.pendingSync && chrome.statusClass === "") showStatus("");
}

export function dirtyNow(): boolean {
  if (!chrome.revision) return false;
  const draft = state.options;
  return Object.hasOwn(draft, "pagePort") || JSON.stringify(L.pruned(draft)) !== state.saved;
}

export function uniqueName(base: string, taken: object): string {
  if (!Object.hasOwn(taken, base)) return base;
  for (let i = 2; ; i++) if (!Object.hasOwn(taken, `${base}-${i}`)) return `${base}-${i}`;
}

/** 主视图在选中项切换、保存或还原后递增，用于重建表单。 */
export function refreshMain(): void {
  chrome.renderVersion++;
  ensureSelection();
  touch();
}

export function select(sel: Selection, focusError = false): void {
  const closingEditor = "name" in state.sel && listFor(state.sel.kind).kind === sel.kind;
  state.sel = sel;
  state.activeSection.clear();
  if ("name" in sel && !focusError) state.activeSection.set(scopeOf(sel), "基本");
  refreshMain();
  if (sel.kind === "routes") void refreshDiscovered();
  if (!("name" in sel) && !closingEditor) window.scrollTo(0, 0);
}



// ---------- 宿主目录 ----------
export async function refreshDiscovered(): Promise<void> {
  try {
    const response = await pageFetch("api/takeover/catalog", {});
    if (!response.ok) return;
    const reply = await response.json();
    if (!isObj(reply) || !isObj(reply.models)) return;
    const next: typeof chrome.discoveredCatalog = Object.create(null);
    for (const [alias, info] of Object.entries(reply.models)) {
      if (!isObj(info) || !Array.isArray(info.providers)) continue;
      const sourceAlias = typeof info.sourceAlias === "string" ? info.sourceAlias : alias;
      for (const id of info.providers) {
        if (typeof id === "string") (next[id] ??= []).push(sourceAlias);
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(chrome.discoveredCatalog)) {
      chrome.discoveredCatalog = next;
      if (state.sel.kind === "routes") refreshMain();
    }
  } catch { /* 页面仍可使用静态模型声明编辑覆盖。 */ }
}

export function listFor(kind: EntryKind) {
  return { kind: kind === "provider" ? "providers" : "templates" } as const;
}

export function navCount(sel: Selection): number {
  if (sel.kind === "providers" || sel.kind === "templates") {
    const prefix = sel.kind === "providers" ? "provider:" : "template:";
    return state.errors.filter((error) => error.scope.startsWith(prefix) || (sel.kind === "templates" && error.scope === "defaultTemplate")).length;
  }
  return sel.kind === "transfer" ? 0 : errorsFor(scopeOf(sel)).length;
}

// 整数形式的键会被 JS 自动排到最前，只有这种情况需要单独记录页面顺序。
export function entryNames(kind: EntryKind): string[] {
  const key = listFor(kind).kind;
  const bucket = state.options[key];
  const names = Object.keys(isObj(bucket) ? bucket : {});
  const order = state.options.pageEntryOrder?.[key];
  if (!Array.isArray(order)) return names;
  const remaining = new Set(names);
  return [...order.filter((name) => remaining.delete(name)), ...remaining];
}

function setEntryOrder(kind: EntryKind, names: string[]): void {
  const key = listFor(kind).kind;
  const bucket = state.options[key];
  const ordered = Object.fromEntries(names.map((name) => [name, bucket[name]]));
  state.options[key] = ordered;
  if (Object.keys(ordered).some((name, i) => name !== names[i])) {
    if (!isObj(state.options.pageEntryOrder)) state.options.pageEntryOrder = {};
    state.options.pageEntryOrder[key] = names;
  } else if (isObj(state.options.pageEntryOrder)) {
    delete state.options.pageEntryOrder[key];
    if (!Object.keys(state.options.pageEntryOrder).length) delete state.options.pageEntryOrder;
  }
}

export function moveEntry(kind: EntryKind, name: string, to: number): void {
  const names = entryNames(kind);
  const from = names.indexOf(name);
  if (from < 0 || from === to || to < 0 || to >= names.length) return;
  names.splice(from, 1);
  names.splice(to, 0, name);
  setEntryOrder(kind, names);
  touch();
}

// ---------- 新建 / 重命名 / 删除 ----------
export function addTemplate(): void {
  state.options.templates = isObj(state.options.templates) ? state.options.templates : {};
  const name = uniqueName("template", state.options.templates);
  state.options.templates[name] = {};
  select({ kind: "template", name });
}

export function addProvider(): void {
  state.options.providers = isObj(state.options.providers) ? state.options.providers : {};
  if (Object.keys(state.options.providers).length >= L.MAX_PROVIDERS) return showStatus(`最多支持 ${L.MAX_PROVIDERS} 个供应商`, "error");
  const id = uniqueName("provider", state.options.providers);
  state.options.providers[id] = { name: "新供应商" };
  select({ kind: "provider", name: id });
}

export function duplicateProvider(id: string): void {
  const providers = state.options.providers!;
  const id2 = uniqueName(`${id}-copy`, providers);
  providers[id2] = L.clone(providers[id]);
  select({ kind: "provider", name: id2 });
}

function updateSummaryProvider(from: string, to?: string): void {
  const { defaultTemplate, templates, providers } = state.options;
  for (const cfg of [defaultTemplate, ...Object.values(templates ?? {}), ...Object.values(providers ?? {})]) {
    if (!isObj(cfg?.summary) || cfg.summary.provider !== from) continue;
    if (to) cfg.summary.provider = to;
    else delete cfg.summary.provider;
  }
}

export function removeEntry(kind: EntryKind, name: string): void {
  if (kind === "provider") {
    delete state.options.providers![name];
    updateSummaryProvider(name);
  } else {
    delete state.options.templates![name];
    for (const cfg of Object.values(state.options.providers ?? {}) as PageObject[]) {
      if (Array.isArray(cfg?.templates)) {
        cfg.templates = cfg.templates.filter((t) => t !== name);
        if (!cfg.templates.length) delete cfg.templates;
      }
    }
  }
  if (state.options.pageEntryOrder?.[listFor(kind).kind]) setEntryOrder(kind, entryNames(kind));
  select(listFor(kind));
}

export function renameEntry(kind: EntryKind, from: string, to: string): boolean {
  to = to.trim();
  const bucket = (kind === "provider" ? state.options.providers : state.options.templates)!;
  if (to === from) return true;
  if (!to || (kind === "provider" && !L.ID_RE.test(to)) || Object.hasOwn(bucket, to)) {
    showStatus(!to ? "名称不能为空" : Object.hasOwn(bucket, to) ? `“${to}” 已存在` : "ID 只能用小写字母、数字、_ 或 -，且以字母或数字开头", "error");
    return false;
  }
  const names = entryNames(kind);
  L.renameKey(bucket, from, to);
  setEntryOrder(kind, names.map((name) => name === from ? to : name));
  if (kind === "provider") updateSummaryProvider(from, to);
  else for (const cfg of Object.values(state.options.providers ?? {}) as PageObject[]) {
    if (Array.isArray(cfg?.templates)) cfg.templates = cfg.templates.map((t) => (t === from ? to : t));
  }
  state.sel = { kind, name: to };
  state.activeSection.clear();
  state.activeSection.set(scopeOf(state.sel), "基本");
  showStatus("");
  touch();
  return true;
}

// ---------- 保存 / 还原 / 迁移 / 重启 ----------
async function syncHost(): Promise<void> {
  showStatus("服务已即时应用，正在同步当前 Magpie…");
  try {
    const reloaded = await globalThis.AutocompactHost.reload();
    chrome.pendingSync = false;
    showStatus(reloaded ? "服务已即时应用，当前 Magpie 已同步。" : "服务已保存；请手动重新加载 Magpie。", "ok");
  } catch (error) {
    chrome.pendingSync = true;
    showStatus(`服务已保存并即时应用；宿主同步失败：${(error as Error).message ?? error}。请重试宿主同步。`, "error");
  }
}

export async function save(): Promise<void> {
  if (!chrome.revision || chrome.saving) return;
  if (chrome.pendingSync) {
    chrome.saving = true;
    touch();
    try { await syncHost(); } finally { chrome.saving = false; touch(); }
    return;
  }
  touch();
  if (state.errors.length) {
    const first = state.errors[0];
    const cut = first.scope.indexOf(":"), kind = cut < 0 ? first.scope : first.scope.slice(0, cut), name = cut < 0 ? "" : first.scope.slice(cut + 1);
    const location = [name, first.field].filter(Boolean).join(" · ");
    showStatus("有 " + state.errors.length + " 个问题，无法保存：" + (location ? location + " " : "") + first.message, "error");
    if (kind !== "root" && (scopeOf(state.sel) !== first.scope || "name" in state.sel)) {
      select(kind === "defaultTemplate" || kind === "settings" || kind === "telegram" || kind === "routes" ? { kind } : kind === "template" ? { kind: "template", name } : { kind: "provider", name }, true);
    }
    return;
  }
  const payload = L.pruned(state.options);
  const draft = JSON.stringify(state.options);
  const importedPort = Object.hasOwn(state.options, "pagePort");
  chrome.saving = true;
  touch();
  showStatus("正在保存…");
  try {
    const saved = await configRequest("set", { options: payload, revision: chrome.revision });
    chrome.revision = saved.revision;
    state.saved = JSON.stringify(L.pruned(saved.options));
    const edited = JSON.stringify(state.options) !== draft;
    if (!edited) {
      state.options = L.clone(saved.options);
      ensureSelection();
      refreshMain();
    }
    if (saved.registrationChanged) {
      chrome.pendingSync = true;
      touch();
      await syncHost();
    } else showStatus("服务已保存并即时应用。", "ok");
    if (edited || importedPort) showStatus(`${chrome.statusText}${edited ? "当前新草稿尚未保存。" : ""}${importedPort ? portWarning : ""}`, chrome.statusClass);
  } catch (error) {
    showStatus(`保存失败：${(error as Error).message ?? error}`, "error");
  } finally {
    chrome.saving = false;
    touch();
  }
}

export async function migrateAndSave(): Promise<void> {
  if (!chrome.revision || chrome.saving) return;
  try {
    const result = L.migrateLegacyCheckinCredentials(state.options);
    state.options = result.options;
    refreshMain();
    showStatus(`已迁移 ${result.accounts} 个 API key 账号的签到凭据，正在保存…`);
    await save();
  } catch (error) {
    showStatus(`迁移失败：${(error as Error).message ?? error}`, "error");
  }
}

export function revert(): void {
  state.options = JSON.parse(state.saved);
  showStatus(chrome.pendingSync ? "服务已保存，仍需重试宿主同步。" : "", chrome.pendingSync ? "error" : "");
  refreshMain();
}

export async function restartService(): Promise<void> {
  if (!chrome.revision || chrome.saving) return;
  chrome.saving = true;
  touch();
  showStatus("正在重启服务…");
  try {
    const response = await pageFetch("api/service/restart", {});
    if (!response.ok) {
      let message: unknown;
      try { message = (await response.json())?.error; } catch { message = undefined; }
      throw new Error(typeof message === "string" && message ? message : `服务重启失败（HTTP ${response.status}）`);
    }
    await response.body?.cancel();
    if (!(await waitForService())) throw new Error("服务重启超时，请稍后刷新页面");
    const clean = !dirtyNow();
    const loaded = await configRequest("get", {});
    chrome.revision = loaded.revision;
    state.saved = JSON.stringify(L.pruned(loaded.options));
    if (clean) {
      state.options = L.clone(loaded.options);
      ensureSelection();
      refreshMain();
    }
    showStatus("服务已重启。", "ok");
  } catch (error) {
    showStatus(`重启服务失败：${(error as Error).message ?? error}`, "error");
  } finally {
    chrome.saving = false;
    touch();
  }
}

// ---------- 初始化 ----------
export async function initialize(): Promise<boolean> {
  try {
    const loaded = await configRequest("get", {});
    chrome.cardLayout = loaded.cardLayout;
    chrome.overviewRange = loaded.overviewRange;
    state.options = L.clone(loaded.options);
    chrome.revision = loaded.revision;
    state.saved = JSON.stringify(L.pruned(state.options));
    return true;
  } catch (error) {
    showStatus(`读取配置失败：${(error as Error).message ?? error}`, "error");
    return false;
  }
}

// 页面级 hooks 供 Telegram 页面注册（隐藏/离开时暂停或停止扫码会话）。
declare global {
  var AutocompactEditor: { pauseTelegram?: () => void; stopTelegram?: () => void } | undefined;
}
