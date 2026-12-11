import { providerSettings, balanceStyle, accountModels, modelMap, providerBaseURLs, accountHeaders, providerCredential, resolveSummaryProvider } from "./provider-config.js";
import { createUpstreamFallback } from "./upstream-fallback.js";
import { createSessionTransport } from "./session-transport.js";
import { enrichModels, loadModelCatalog } from "./model-metadata.js";
import { providerUsage } from "./provider-balance.js";
import { createProviderCheckin } from "./provider-checkin.js";

// Cache favicon discovery results to avoid repeated requests
const faviconCache = new Map();
// Magpie invokes one slot per provider with the same options object. Share each
// provider's queue with foreign summary callers without leaking across installs.
const upstreamCache = new WeakMap();

// Export for testing
export function clearFaviconCache() {
  faviconCache.clear();
}

function htmlAttributes(tag) {
  const attributes = {};
  for (const match of tag.matchAll(/([^\s=<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    attributes[match[1].toLowerCase()] = (match[2] ?? match[3] ?? match[4]).replace(/&amp;/gi, "&");
  }
  return attributes;
}

async function faviconHTML(response) {
  if (!response.ok || !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    return "";
  }
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let html = "", size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return html + decoder.decode();
      size += value.byteLength;
      if (size > 256 * 1024) return "";
      html += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel(); }
}

async function discoverFavicon(baseURL, config) {
  const origin = new URL(baseURL).origin;
  // Keep relaxed TLS/protocol probes separate from normally verified requests.
  const cacheKey = JSON.stringify([origin, config.http1Only === true, config.rejectUnauthorized !== false]);
  if (faviconCache.has(cacheKey)) return faviconCache.get(cacheKey);
  const requestOptions = {
    signal: AbortSignal.timeout(5000), credentials: "omit",
    ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
    ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
  };
  // Never use API auth headers for public site discovery, including CDN icons.
  const probe = async (url) => {
    try {
      const response = await fetch(url, requestOptions);
      const isImage = response.ok && /^image\//i.test(response.headers.get("content-type") ?? "");
      await response.body?.cancel();
      return isImage ? url : null;
    } catch { return null; }
  };
  try {
    // GET also works on sites that reject HEAD. A 200 HTML SPA fallback is not an icon.
    let icon = await probe(new URL("/favicon.ico", origin).href);
    if (!icon) {
      const response = await fetch(new URL("/", origin), requestOptions);
      const html = (await faviconHTML(response)).replace(/<!--[\s\S]*?-->/g, "");
      let documentURL = response.url || origin + "/";
      const base = html.match(/<base\b[^>]*>/i);
      if (base) {
        try { documentURL = new URL(htmlAttributes(base[0]).href, documentURL).href; } catch { /* Ignore invalid base tags. */ }
      }
      const candidates = new Set();
      for (const link of html.matchAll(/<link\b[^>]*>/gi)) {
        const attributes = htmlAttributes(link[0]);
        if (!attributes.rel?.toLowerCase().split(/\s+/).some((rel) => rel === "icon" || rel === "apple-touch-icon") || !attributes.href) continue;
        try {
          const url = new URL(attributes.href, documentURL);
          if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) candidates.add(url.href);
        } catch { /* Ignore malformed icon URLs. */ }
        if (candidates.size >= 6) break;
      }
      for (const url of candidates) { icon = await probe(url); if (icon) break; }
    }
    if (icon) faviconCache.set(cacheKey, icon);
    return icon;
  } catch { return null; }
}

// Magpie requires one module export per auth/provider hook pair.
export const MAX_PROVIDERS = 64;

function mergeConfig(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === "object" && !Array.isArray(value)
      && target[key] && typeof target[key] === "object" && !Array.isArray(target[key])) {
      target[key] = mergeConfig({ ...target[key] }, value);
    } else target[key] = value;
  }
  return target;
}

export function configurations(options = {}) {
  if (Object.hasOwn(options, "provider")) throw new Error("顶层 provider 配置已移除，请迁移到 providers: { \"供应商 ID\": { ... } }");
  const global = options.global ?? {};
  if (!global || typeof global !== "object" || Array.isArray(global)) throw new Error("global 必须是配置对象");
  const templates = options.templates ?? {};
  if (!templates || typeof templates !== "object" || Array.isArray(templates)) throw new Error("templates 必须是以模板 ID 为键的对象");
  for (const [name, template] of Object.entries(templates)) {
    if (!name.trim()) throw new Error("template ID 不能为空");
    if (!template || typeof template !== "object" || Array.isArray(template)) throw new Error(`模板 ${name} 必须是配置对象`);
  }
  if (options.providers !== undefined) {
    if (!options.providers || typeof options.providers !== "object" || Array.isArray(options.providers)) throw new Error("providers 必须是以供应商 ID 为键的对象");
    const entries = Object.entries(options.providers);
    if (entries.length > MAX_PROVIDERS) throw new Error(`最多支持 ${MAX_PROVIDERS} 个显式供应商`);
    return entries.map(([id, config]) => {
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("每个 provider 必须是配置对象");
      if (config.id !== undefined && config.id !== id) throw new Error("provider.id 必须与 providers 中的键一致");
      const references = config.templates ?? [];
      if (!Array.isArray(references) || references.some((name) => typeof name !== "string" || !Object.hasOwn(templates, name))) {
        throw new Error(`${id}.templates 必须引用已定义的模板 ID`);
      }
      const { templates: _templates, id: _id, ...provider } = config;
      const inherited = references.reduce((merged, name) => mergeConfig(merged, templates[name]), mergeConfig({}, global));
      return { ...mergeConfig(inherited, provider), id };
    });
  }
  return [];
}

function validate(config) {
  if (config.enabled === false) return;
  const id = config.id;
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error("provider.id must contain lowercase letters, digits, _ or -");
  providerSettings(config, id);
  providerCredential(config, id);
}

export async function providerSlot(slot, input, options = {}) {
  const configs = configurations(options);
  // Validate the whole file before any credential writes or registration.
  configs.forEach(validate);
  const summaryProviders = Object.fromEntries(configs.map((config) => [config.id, config]));
  for (const config of configs) if (config.enabled !== false) resolveSummaryProvider(config.summary, config.id, summaryProviders);
  if (slot >= configs.length) return {};
  const config = configs[slot];
  if (config.enabled === false) return {};
  const id = config.id;
  const configured = providerSettings(config, id);
  const credential = providerCredential(config, id);
  let upstreams = upstreamCache.get(options);
  if (!upstreams) { upstreams = new Map(); upstreamCache.set(options, upstreams); }
  for (const entry of configs) if (entry.enabled !== false) {
    const candidate = createUpstreamFallback(entry, entry.id);
    if (upstreams.get(entry.id)?.scope !== candidate.scope) upstreams.set(entry.id, candidate);
  }
  const automaticMetadata = config.models === undefined || Array.isArray(config.models);
  const withMetadata = async (models) => automaticMetadata ? enrichModels(models, config, await loadModelCatalog()) : models;
  const discovered = new Map();
  const discover = (signal) => {
    if (!discovered.has(credential)) {
      const pending = fetchModels(config, upstreams.get(id), signal).then(withMetadata);
      discovered.set(credential, pending);
      pending.catch(() => { if (discovered.get(credential) === pending) discovered.delete(credential); });
    }
    return discovered.get(credential);
  };
  return {
    async config(cfg) {
      if (typeof input?.client?.auth?.set !== "function") throw new Error("Magpie client.auth.set is required for configured keys");
      await input.client.auth.set({ path: { id }, body: { type: "api", key: credential } });
      cfg.provider ??= {};
      const searches = config.enableAlphaSearch === true || config.enableSearch === true;
      const webSocket = config.enableWebSocket === true;
      cfg.provider[id] = { name: config.name ?? id, npm: configured.npm, api: configured.baseURL, models: configured.models, searches };
      // Explicit icons take precedence; discovery uses the site root, not the API path.
      const icon = config.icon ?? await discoverFavicon(configured.baseURL, config);
      if (icon) cfg.provider[id].icon = icon;
      if (webSocket) cfg.provider[id].webSocket = true;
      if (config.models === undefined) {
        const models = await discover();
        if (models) cfg.provider[id].models = models;
      } else if (automaticMetadata) cfg.provider[id].models = await withMetadata(configured.models);
    },
    auth: {
      provider: id,
      methods: [],
      // Balance is display-only and aggregates the configured credential pool,
      // never stale credentials passed by the host's saved login metadata.
      ...(balanceStyle(config) === "none" ? {} : { usage: async () => providerUsage(config) }),
      ...(config.checkin ? { checkin: createProviderCheckin(config) } : {}),
      async loader() {
        // A single lazy transport belongs to this configured provider. Stored
        // account metadata never overrides its endpoint, policy or credential.
        let transport;
        return {
          baseURL: configured.baseURL,
          async fetch(input, init) {
            const settings = configured;
            const request = new Request(input, init);
            // Do not forward account credentials to a stale or overridden URL.
            const target = new URL(request.url), base = new URL(settings.baseURL + "/");
            if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname)) return Response.json({ error: { message: "请求地址与当前账号的 Base URL 不匹配，请刷新供应商模型" } }, { status: 400 });
            let headers = new Headers(request.headers);
            for (const [key, value] of Object.entries(settings.config.headers ?? {})) headers.set(key, value);
            headers = accountHeaders(headers, credential, settings.protocol);
            if (!transport) {
              transport = createSessionTransport(settings.transportOptions, { stateDir: settings.stateDir, summaryProviders, upstreams });
              transport.catch(() => { transport = undefined; });
            }
            return (await transport).fetch(id, new Request(request, { headers }));
          },
        };
      },
    },
    provider: { id, async models(provider, { signal } = {}) {
      if (config.models !== undefined) {
        if (!automaticMetadata) return provider.models;
        return accountModels({ ...configured, models: await withMetadata(configured.models) }, id);
      }
      const models = await discover(signal);
      return accountModels({ ...configured, models }, id);
    } },
  };
}

// A bounded startup request; failures leave registration intact and can be
// retried by Magpie's model refresh. Never include upstream bodies or keys in errors.
async function fetchModels(config, upstream, signal) {
  const timeout = AbortSignal.timeout(8000);
  const headers = new Headers(config.headers ?? {});
  let response;
  try {
    response = await upstream.fetch(new URL("models", providerBaseURLs(config)[0]), {
      headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
      ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
    });
  } catch {
    throw new Error(`${config.id}: 获取 /models 失败，请检查上游连接或手动配置 models`);
  }
  if (!response.ok) throw new Error(`${config.id}: 获取 /models 失败（HTTP ${response.status}）`);
  try {
    const body = await response.json();
    const ids = [...new Set((Array.isArray(body.data) ? body.data : []).map((m) => m?.id).filter((v) => typeof v === "string" && v.trim()))];
    return modelMap(ids);
  } catch {
    throw new Error(`${config.id}: /models 未返回有效模型列表，请手动配置 models`);
  }
}
