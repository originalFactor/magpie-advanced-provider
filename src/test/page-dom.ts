// happy-dom 测试驱动：挂载 Vue 配置页（与页面服务共用 page-build），
// 提供旧版断言使用的 DOM 查询与事件辅助。
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { afterEach } from "node:test";
import { classicScript, editorScript } from "../lib/page-build.ts";
import { disableSyncFlush, dispatchSync, enableSyncFlush, makeShim, setFireSettle, type Shim } from "./page-shim.ts";

// 每个用例结束后卸载 Vue 应用并关闭 happy-dom 窗口，释放定时器与事件监听。
const teardowns: (() => void)[] = [];
afterEach(() => { while (teardowns.length) { try { teardowns.pop()!(); } catch { /* 清理失败不影响用例结果 */ } } });

// 进程原生定时器与时钟：用例注入可控定时器后，驱动自身的等待仍使用原生实现。
const nativeTimers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, Date: globalThis.Date };
setFireSettle((resolve) => { nativeTimers.setTimeout(resolve, 20); });
type TestOptions = Record<string, unknown>;

/** 用例可注入的运行时覆盖（令牌、配置响应、fetch 与宿主事件）。 */
interface Runtime {
  token?: string;
  staleToken?: boolean;
  loadResponse?: Response;
  beforeSave?: () => Promise<void> | void;
  registrationChanged?: boolean;
  exportOptions?: TestOptions;
  exportWarnings?: string[];
  exportFailure?: boolean;
  overviewPage?: boolean;
  providerModels?: (body: PageObject) => Promise<Response> | Response;
  fetch?: (url: string, init: RequestInit) => Promise<Response | undefined> | Response | undefined;
  capabilities?: (url: string, init: RequestInit) => Promise<Response> | Response;
  AutocompactHost?: { reload(): Promise<boolean> };
  addEventListener?: (name: string, callback: () => void) => void;
  removeEventListener?: (name: string) => void;
  setTimeout?: (cb: () => void, ms?: number) => unknown;
  clearTimeout?: (id: never) => void;
  setInterval?: (cb: () => void, ms?: number) => unknown;
  clearInterval?: (id: never) => void;
  Date?: { now(): number };
}

export interface PageHandle {
  window: Window;
  document: Document;
  roots: Record<"sidebar" | "main" | "status" | "save" | "revert" | "migrate" | "restart", Shim>;
  all(root?: Shim): Shim[];
  byLabel(label: string): Shim | undefined;
  field(label: string): Shim | undefined;
  nav(name: string): Shim;
  json(): any;
  importFile(text: string, size?: number): Promise<void>;
  requests: { action: string; body: PageObject }[];
  saved(): any;
  makeNextSaveStale(): void;
  visibility(hidden: boolean): void;
  settle(ms?: number): Promise<void>;
}

/** 用例注入的 Date 只提供 now()：保留构造函数，让其它代码仍可 new Date()。 */
function fakeDate(stub: unknown): DateConstructor {
  const now = typeof (stub as { now?: unknown }).now === "function" ? (stub as { now(): number }).now : nativeTimers.Date.now;
  const Fake = function (this: unknown, ...args: unknown[]) {
    if (!(this instanceof Fake)) return new nativeTimers.Date(now()).toString();
    return args.length ? new nativeTimers.Date(...(args as [])) : new nativeTimers.Date(now());
  } as unknown as DateConstructor;
  Object.setPrototypeOf(Fake, nativeTimers.Date);
  (Fake as { prototype: unknown }).prototype = nativeTimers.Date.prototype;
  Fake.now = () => Number(now());
  return Fake;
}

/** 将 happy-dom 安装为当前测试进程的 DOM 全局，并挂载 Vue 配置页。 */
export async function loadPage(options: TestOptions, runtime: Runtime = {}): Promise<PageHandle> {
  // 每个用例从关闭同步刷新开始：上一用例的同步刷新会干扰新应用异步初始化。
  disableSyncFlush();
  const appScript = await editorScript();
  const [checkinCron, logic] = await Promise.all([classicScript("checkin-cron"), classicScript("logic")]);
  const window = new Window({ url: "http://127.0.0.1:1/" }) as unknown as Window & globalThis.Window;
  // happy-dom 没有 canvas 2D 上下文：给 ECharts 一个足够用的桩，图表才能在测试里初始化。
  const canvasProto = window.HTMLCanvasElement?.prototype as unknown as { getContext?: (type: string) => unknown } | undefined;
  if (canvasProto?.getContext) {
    canvasProto.getContext = function () {
      const ctx: Record<string | symbol, unknown> = {
        canvas: this, measureText: (text: string) => ({ width: String(text).length * 6 }), getImageData: () => ({ data: new Uint8ClampedArray(4) }),
        createLinearGradient: () => ({ addColorStop() {} }), createRadialGradient: () => ({ addColorStop() {} }), createPattern: () => ({}),
        save() {}, restore() {}, scale() {}, rotate() {}, translate() {}, transform() {}, setTransform() {}, resetTransform() {},
        clearRect() {}, fillRect() {}, strokeRect() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, arcTo() {}, rect() {}, fill() {}, stroke() {}, clip() {},
        fillText() {}, strokeText() {}, drawImage() {}, setLineDash() {}, getLineDash: () => [], isPointInPath: () => false, isPointInStroke: () => false,
      };
      return new Proxy(ctx, { get(target, key) { if (key in target) return target[key]; return () => undefined; }, set(target, key, value) { target[key] = value; return true; } });
    };
  }
  // UA 含 jsdom：Vue 据此跳过低价值的环境探测（如 devtools 钩子的 3 秒重放定时器）。
  try { Object.defineProperty(window.navigator, "userAgent", { value: "jsdom", configurable: true }); } catch { /* 只读则跳过 */ }
  const document = window.document as unknown as Document;
  const assign = (key: string, value: unknown) => {
    try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch { /* 只读全局跳过 */ }
  };
  assign("window", window);
  assign("document", document);
  assign("location", window.location);
  assign("HTMLElement", window.HTMLElement);
  assign("Element", window.Element);
  assign("Node", window.Node);
  assign("Text", window.Text);
  assign("Comment", window.Comment);
  assign("DocumentFragment", window.DocumentFragment);
  assign("SVGElement", window.SVGElement);
  assign("Event", window.Event);
  assign("CustomEvent", window.CustomEvent);
  assign("MouseEvent", window.MouseEvent);
  assign("KeyboardEvent", window.KeyboardEvent);
  assign("PointerEvent", window.PointerEvent);
  assign("EventTarget", window.EventTarget);
  assign("CSSStyleSheet", window.CSSStyleSheet);
  assign("getComputedStyle", window.getComputedStyle.bind(window));
  assign("requestAnimationFrame", (cb: (time: number) => void) => setTimeout(() => cb(Date.now()), 0));
  assign("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  assign("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // 用例可注入 addEventListener 以捕获 magpie-hide 等宿主事件。
  assign("addEventListener", runtime.addEventListener ?? window.addEventListener.bind(window));
  assign("removeEventListener", runtime.removeEventListener ?? window.removeEventListener.bind(window));
  assign("dispatchEvent", window.dispatchEvent.bind(window));

  let saved: any;
  let version = 0, revision = "fixture-revision-0", staleNextSave = false;
  const requests: { action: string; body: PageObject }[] = [];
  assign("fetch", async (url: string, init: RequestInit = {}) => {
    if (url.startsWith("api/config/")) {
      assert.equal(init.method, "POST");
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("x-page-token"), runtime.token ?? "page-token-fixture");
      if (runtime.staleToken) return Response.json({ error: "配置页已失效，请刷新页面" }, { status: 403 });
      const body = JSON.parse(String(init.body));
      const action = url.slice("api/config/".length);
      requests.push({ action, body });
      if (action === "get") {
        assert.deepEqual(body, {});
        return runtime.loadResponse ?? Response.json({ options: JSON.parse(JSON.stringify(options)), revision });
      }
      if (action === "layout") return new Response(null, { status: 204 });
      if (action === "export") {
        assert.deepEqual(body, {});
        if (runtime.exportFailure) return Response.json({ error: "配置导出失败" }, { status: 500 });
        return Response.json({ options: JSON.parse(JSON.stringify(runtime.exportOptions ?? saved ?? options)), revision, warnings: runtime.exportWarnings ?? [] });
      }
      assert.equal(action, "set");
      assert.deepEqual(Object.keys(body).sort(), ["options", "revision"]);
      if (runtime.beforeSave) await runtime.beforeSave();
      if (staleNextSave || body.revision !== revision) {
        staleNextSave = false;
        return Response.json({ error: "配置已被修改，请复制草稿后刷新页面" }, { status: 409 });
      }
      saved = JSON.parse(JSON.stringify(body.options));
      revision = `fixture-revision-${++version}`;
      return Response.json({ options: saved, revision, registrationChanged: runtime.registrationChanged ?? false });
    }
    if (url === "api/checkin/user-agent") {
      assert.equal(init.method, "POST");
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("x-page-token"), runtime.token ?? "page-token-fixture");
      assert.deepEqual(JSON.parse(String(init.body)), {});
      return Response.json({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36" });
    }
    if (url === "api/overview" && !runtime.overviewPage) return Response.json({ accounts: [] });
    if (url.startsWith("api/capabilities/")) return runtime.capabilities ? runtime.capabilities(url, init) : Response.json({ capabilities: [] });
    if (url === "api/provider/models") return runtime.providerModels?.(JSON.parse(String(init.body))) ?? Response.json({ models: {} });
    if (runtime.fetch) return await runtime.fetch(url, init);
    if (url === "api/telegram/status") return Response.json({ state: "empty" });
    if (url === "api/telegram/start") return Response.json({ state: "starting" });
    if (url === "index.html") return new Response('<meta name="page-token" content="page-token-fixture">', { status: 200, headers: { "content-type": "text/html" } });
    throw new Error(`unexpected request: ${url}`);
  });

  // 用例可注入可控的定时器与时钟（扫码轮询、二维码过期倒计时）。
  for (const key of ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] as const) {
    if (runtime[key] !== undefined) assign(key, runtime[key]);
    else assign(key, (nativeTimers as Record<string, unknown>)[key]);
  }
  assign("Date", runtime.Date === undefined ? nativeTimers.Date : fakeDate(runtime.Date));
  if (runtime.AutocompactHost) assign("AutocompactHost", runtime.AutocompactHost);
  else assign("AutocompactHost", { reload: async () => false });
  assign("AutocompactTelegramConfig", globalThis.AutocompactTelegramConfig);
  const html = '<meta name="page-token" content="page-token-fixture"><div id="app"></div>';
  document.body.innerHTML = html;

  // 经典脚本：运行时元数据先于 logic。
  const runClassic = (source: string) => { new Function(source)(); };
  runClassic(checkinCron);
  runClassic(readFileSync(new URL("../../page/telegram-config.js", import.meta.url), "utf8"));
  runClassic(logic);

  // 编辑器产物是经典脚本；直接执行获得独立作用域，避免 ESM 缓存长期保留几十份模块实例。
  new Function(appScript)();
  const settle = async (ms = 30) => { await new Promise((resolve) => nativeTimers.setTimeout(resolve, ms)); };
  // 初始化可能经过令牌刷新等多轮请求；等待主视图出现再继续（最长 2 秒）。
  for (let waited = 0; waited < 2000 && !document.querySelector("nav.sidebar"); waited += 10) await settle(10);
  await settle(20);
  // 初始化完成后再启用同步刷新：它只用于事件处理后的即时断言。
  teardowns.push(() => {
    const app = (document.querySelector("#app") as (Element & { __vue_app__?: { unmount(): void } }) | null)?.__vue_app__;
    app?.unmount();
    (window as unknown as { happyDOM?: { close(): Promise<void> } }).happyDOM?.close?.().catch(() => {});
  });
  enableSyncFlush();

  const $ = (sel: string) => document.querySelector(sel) as HTMLElement;
  const rootsEl = {
    sidebar: $('nav[aria-label="配置导航"]'),
    main: $("main.content"),
    status: $("#status"),
    save: $("#save") as HTMLButtonElement,
    revert: $("#revert") as HTMLButtonElement,
    migrate: $("#migrate") as HTMLButtonElement,
    restart: $("#restart") as HTMLButtonElement,
  };
  assert.ok(rootsEl.main, "主视图已挂载");
  // 同一元素复用同一包装，保证 Element 身份比较（如轮询后输入框不变）成立。
  const shim = (el: Element) => ((el as Element & { __shim?: Shim }).__shim ??= makeShim(el, window));
  for (const [key, el] of Object.entries(rootsEl)) assert.ok(el, `缺少根元素 ${key}: ${JSON.stringify(document.body.innerHTML.slice(0, 300))}`);
  const roots = Object.fromEntries(Object.entries(rootsEl).map(([key, el]) => [key, shim(el)])) as Record<keyof typeof rootsEl, Shim>;

  const all = (rootEl: Element | Shim = rootsEl.main): Shim[] => {
    const base = "el" in rootEl ? rootEl.el : rootEl;
    return [shim(base), ...Array.from(base.querySelectorAll("*")).map((el) => shim(el))];
  };
  const byLabel = (label: string): Shim | undefined => {
    for (const card of all()) if (card.tag === "details" && card.className.includes("model collapsible") && !card.open) {
      const summary = card.el.querySelector("summary");
      if (summary && label.startsWith(`${summary.textContent?.trim()} `)) (card.el as HTMLDetailsElement).open = true;
    }
    return all().find((el) => el.attrs["aria-label"] === label);
  };
  const field = (label: string): Shim | undefined => all().find((el) =>
    el.children[0]?.className.includes("field-head") && el.children[0].children[0]?.textContent === label);
  const nav = (name: string): Shim => {
    const found = all(rootsEl.sidebar).find((el) => el.tag === "button" && el.children.some((child) => child.className === "nav-label" && child.textContent === name));
    if (found) return found;
    const template = name === "默认模板" || Object.hasOwn((options.templates ?? {}) as object, name);
    nav(template ? "模板" : "供应商").fire("click");
    const row = byLabel((template ? "编辑模板 " : "编辑供应商 ") + name);
    assert.ok(row, "未找到配置项 " + name);
    return row;
  };
  const json = (): any => JSON.parse(JSON.stringify(saved ?? options));
  const importFile = async (text: string, size = new TextEncoder().encode(text).length) => {
    nav("导入/导出").fire("click");
    const control = byLabel("导入 JSON 配置文件")!;
    control.files = [{ name: "fixture.json", text: async () => text, size }];
    await control.fire("change");
    if (byLabel("导入 JSON 输入框")?.value === text) {
      await all().find(el => el.tag === "button" && el.textContent === "载入草稿")!.fire("click");
    }
  };
  if (!runtime.overviewPage && Object.keys((options.providers ?? {}) as object).length) {
    const [id, provider] = Object.entries(options.providers as Record<string, PageObject>)[0];
    await settle(10);
    nav(String(provider.name ?? id)).fire("click");
    await settle(20);
  }
  return {
    window, document, roots, all, byLabel, field, nav, json, importFile, requests,
    saved: () => saved, makeNextSaveStale() { staleNextSave = true; },
    visibility(hidden: boolean) { Object.defineProperty(document, "hidden", { value: hidden, configurable: true }); dispatchSync(document, "visibilitychange"); },
    settle,
  };
}
