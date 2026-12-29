(() => {
  let hostTheme = false;
  const scheme = window.matchMedia("(prefers-color-scheme: dark)");
  function fallback() {
    if (hostTheme) return;
    document.documentElement.dataset.theme = scheme.matches ? "dark" : "light";
    document.documentElement.style.colorScheme = scheme.matches ? "dark" : "light only";
  }
  fallback();
  scheme.addEventListener("change", fallback);
  const embedded = window !== parent;
  let flight: Promise<boolean> | undefined;
  globalThis.AutocompactHost = {
    reload() {
      if (!embedded) return Promise.resolve(false);
      if (flight) return flight;
      flight = reload().finally(() => { flight = undefined; });
      return flight;
    },
  };
  if (!embedded) return;

  const object = (value: unknown): value is PageObject => value !== null && typeof value === "object" && !Array.isArray(value);
  let origin: string | undefined, nextId = 2;
  type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: Parameters<typeof clearTimeout>[0] };
  const pending = new Map<number, Pending>();
  let hello: { resolve(value: Error | undefined): void; timer: Parameters<typeof clearTimeout>[0] } | undefined;
  let ready: Promise<Error | undefined> | undefined;
  function handshake() {
    if (origin !== undefined) return Promise.resolve(undefined);
    if (ready) return ready;
    const { promise, resolve } = Promise.withResolvers<Error | undefined>();
    ready = promise;
    hello = { resolve, timer: setTimeout(() => {
      hello = undefined;
      ready = undefined;
      resolve(new Error("宿主连接超时，请重试宿主同步"));
    }, 5000) };
    parent.postMessage({ magpie: 1, id: 1, method: "hello" }, "*");
    return ready;
  }
  function request(method: string, params?: PageObject) {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("宿主同步超时，请重试宿主同步"));
    }, 10000);
    pending.set(id, { resolve, reject, timer });
    try { parent.postMessage({ magpie: 1, id, method, ...(params === undefined ? {} : { params }) }, origin!); }
    catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    return promise;
  }
  async function reload() {
    const error = await handshake();
    if (error) throw error;
    const options = await request("options.get");
    if (!object(options)) throw new Error("宿主返回的配置无效");
    await request("options.set", { options });
    return true;
  }
  function paint(theme: PageObject) {
    hostTheme = true;
    const root = document.documentElement;
    root.lang = theme.lang || "zh";
    root.dataset.theme = theme.dark ? "dark" : "light";
    root.style.colorScheme = theme.dark ? "dark" : "light only";
    root.toggleAttribute("data-magpie-wall", !!theme.wall);
    for (const [token, value] of Object.entries(theme.tokens ?? {})) root.style.setProperty(`--magpie-${token}`, String(value));
  }
  addEventListener("message", (event) => {
    const msg = event.data;
    if (event.source !== parent || msg?.magpie !== 1 || (origin !== undefined && origin !== event.origin)) return;
    if (origin === undefined) {
      if (!hello || msg.id !== 1 || msg.error || !object(msg.result)) return;
      origin = event.origin;
      clearTimeout(hello.timer);
      hello.resolve(undefined);
      hello = undefined;
      paint(msg.result);
      return;
    }
    const entry = pending.get(msg.id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(typeof msg.error === "string" ? msg.error : msg.error.message || "宿主同步失败"));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.event === "theme" && object(msg.data)) paint(msg.data);
    if (msg.event === "visibility") dispatchEvent(new Event(msg.data?.visible ? "magpie-show" : "magpie-hide"));
  });
  void handshake();
})();
