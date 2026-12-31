import type { TransportFetch } from "./session-request.ts";
import { Agent } from "undici/index.js";
import { createProxyResolver, type ProxyConfig, type ProxyResolver } from "./provider-proxy.ts";
import { connectUpstream } from "./upstream-connection.ts";

interface CodexTlsOptions {
  proxy?: ProxyConfig;
  useCodexTls?: boolean;
  http1Only?: boolean;
  rejectUnauthorized?: boolean;
}

// Each owner closes its own pool; retiring one provider leaves other pools open.
export function createCodexFetch(options: CodexTlsOptions, fetchImpl: TransportFetch = fetch) {
  const resolveProxy = createProxyResolver(options.proxy);
  // The explicit Undici entry bypasses Bun's partial built-in shim.
  const dispatcherFor = (resolve: ProxyResolver) => new Agent({
    allowH2: !!options.useCodexTls && !options.http1Only,
    connect(params, callback) {
      const target = new URL(params.protocol + "//" + params.host);
      const signal = AbortSignal.timeout(10_000);
      void connectUpstream(target, { ...options, signal, resolveProxy: resolve,
        alpn: options.useCodexTls && !options.http1Only ? ["h2", "http/1.1"] : ["http/1.1"] })
        .then(socket => callback(null, socket as NonNullable<Parameters<typeof callback>[1]>), error => callback(error, null));
    },
  });
  const nativeDispatcher = !globalThis.Bun && !options.useCodexTls ? dispatcherFor(resolveProxy) : undefined;
  const open = async (proxy: URL | undefined) => {
    const dispatcher = dispatcherFor(async () => proxy);
    return { dispatcher, send: (await import("codexrequest-node")).fetch };
  };
  const clients = new Map<string, ReturnType<typeof open>>();
  const send: TransportFetch = async (input, init) => {
    if (nativeDispatcher) return fetchImpl(input, { ...init, dispatcher: nativeDispatcher } as RequestInit);
    const proxy = await resolveProxy(new URL(input instanceof Request ? input.url : String(input)));
    if (globalThis.Bun && !options.useCodexTls) return fetchImpl(input, { ...init,
      proxy: proxy ? { url: proxy.href, respectNoProxy: false } : false } as RequestInit);
    const key = proxy?.href ?? "";
    let client = clients.get(key);
    if (!client) { clients.set(key, client = open(proxy)); client.catch(() => clients.delete(key)); }
    const connection = await client;
    const response = await connection.send(input, { ...init, dispatcher: connection.dispatcher } as RequestInit);
    // Bun receives Undici objects. Expose native Responses to the host and runtime.
    const native = new Response(response.body, {
      status: response.status, statusText: response.statusText, headers: [...response.headers],
    });
    Object.defineProperties(native, {
      url: { value: response.url }, redirected: { value: response.redirected }, type: { value: response.type },
    });
    return native;
  };
  return {
    fetch: Object.assign(send, { resolveProxy }),
    async close() { await Promise.all([nativeDispatcher?.close(), ...[...clients.values()].map(client => client.then(connection => connection.dispatcher.close(), () => {}))]); },
  };
}
