import { join } from "node:path";
import { PROTOCOLS, providerSettings, balanceStyle, providerBalanceCredentials, hasCheckinCredential, accountModels, modelMap, providerBaseURLs, accountHeaders, providerCredentials, providerAccounts, resolveSummaryProvider, protocolOf } from "./provider-config.js";
import { createUpstreamFallback } from "./upstream-fallback.js";
import { createSessionTransport } from "./session-transport.js";
import { enrichModels, loadModelCatalog } from "./model-metadata.js";
import { providerUsage } from "./provider-balance.js";
import { createProviderCheckin } from "./provider-checkin.js";
import { failureCode } from "./diagnostics.js";
// Cache favicon discovery results to avoid repeated requests
const faviconCache = new Map();
// Magpie invokes one slot per provider with the same options object. Share each
// provider's queue with foreign summary callers without leaking across installs.
const upstreamCache = new WeakMap();
const accountUpstreamCache = new WeakMap();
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
    if (!reader)
        return "";
    const decoder = new TextDecoder();
    let html = "", size = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                return html + decoder.decode();
            size += value.byteLength;
            if (size > 256 * 1024)
                return "";
            html += decoder.decode(value, { stream: true });
        }
    }
    finally {
        await reader.cancel();
    }
}
async function discoverFavicon(baseURL, config) {
    const origin = new URL(baseURL).origin;
    // Keep relaxed TLS/protocol probes separate from normally verified requests.
    const cacheKey = JSON.stringify([origin, config.http1Only === true, config.rejectUnauthorized !== false]);
    if (faviconCache.has(cacheKey))
        return faviconCache.get(cacheKey);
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
        }
        catch {
            return null;
        }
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
                try {
                    documentURL = new URL(htmlAttributes(base[0]).href, documentURL).href;
                }
                catch { /* Ignore invalid base tags. */ }
            }
            const candidates = new Set();
            for (const link of html.matchAll(/<link\b[^>]*>/gi)) {
                const attributes = htmlAttributes(link[0]);
                if (!attributes.rel?.toLowerCase().split(/\s+/).some((rel) => rel === "icon" || rel === "apple-touch-icon") || !attributes.href)
                    continue;
                try {
                    const url = new URL(attributes.href, documentURL);
                    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
                        candidates.add(url.href);
                }
                catch { /* Ignore malformed icon URLs. */ }
                if (candidates.size >= 6)
                    break;
            }
            for (const url of candidates) {
                icon = await probe(url);
                if (icon)
                    break;
            }
        }
        if (icon)
            faviconCache.set(cacheKey, icon);
        return icon;
    }
    catch {
        return null;
    }
}
// Magpie requires one module export per auth/provider hook pair.
export const MAX_PROVIDERS = 64;
function mergeConfig(target, source) {
    for (const [key, value] of Object.entries(source)) {
        if (value && typeof value === "object" && !Array.isArray(value)
            && target[key] && typeof target[key] === "object" && !Array.isArray(target[key])) {
            target[key] = mergeConfig({ ...target[key] }, value);
        }
        else
            target[key] = value;
    }
    return target;
}
function migrateCheckinCredentials(config, id) {
    const checkin = config.checkin;
    if (!checkin || typeof checkin !== "object" || Array.isArray(checkin)
        || (!Object.hasOwn(checkin, "credential") && !Object.hasOwn(checkin, "credentials")))
        return config;
    const credentials = Object.hasOwn(checkin, "credentials") ? Array.isArray(checkin.credentials)
        ? checkin.credentials.map((value) => typeof value === "string" ? value.trim() : value) : null
        : typeof checkin.credential === "string" ? [checkin.credential] : null;
    if (!Array.isArray(credentials) || !credentials.length
        || credentials.some((value) => typeof value !== "string" || !value.trim())) {
        throw new Error(`${id}.checkin.credential(s) 无法迁移：请提供有效的签到凭据`);
    }
    const source = config.key ?? config.apiKey;
    const entries = Array.isArray(source) ? source : source === undefined ? [] : [source];
    if (!entries.length)
        throw new Error(`${id}.checkin.credential(s) 无法迁移：请先配置 API key`);
    const needsMigration = entries.some((entry) => typeof entry === "string" || !entry || typeof entry !== "object" || entry.cred === undefined);
    if (needsMigration && credentials.length > 1 && credentials.length !== entries.length) {
        throw new Error(`${id}.checkin.credentials 数量必须为 1 或与 API key 账号数量一致，才能自动迁移`);
    }
    const migratedEntries = entries.map((entry, index) => {
        const credential = credentials.length === 1 ? credentials[0] : credentials[index];
        if (typeof entry === "string")
            return { key: entry, cred: credential };
        if (!entry || typeof entry !== "object" || Array.isArray(entry))
            return entry;
        return entry.cred === undefined ? { ...entry, cred: credential } : entry;
    });
    const key = Array.isArray(source) ? migratedEntries : migratedEntries[0];
    const migratedCheckin = { ...checkin };
    delete migratedCheckin.credential;
    delete migratedCheckin.credentials;
    return { ...config, key, ...(config.apiKey === undefined ? {} : { apiKey: key }), checkin: migratedCheckin };
}
export function configurations(options = {}) {
    if (Object.hasOwn(options, "provider"))
        throw new Error("顶层 provider 配置已移除，请迁移到 providers: { \"供应商 ID\": { ... } }");
    const global = options.global ?? {};
    if (!global || typeof global !== "object" || Array.isArray(global))
        throw new Error("global 必须是配置对象");
    const rejectStandaloneBalanceKey = (config, path) => {
        if (Object.hasOwn(config, "balance_key"))
            throw new Error(`${path}.balance_key 已移除，请移入 API key 账号对象，与 cred 同级，值为令牌或 JSON 字符串`);
    };
    rejectStandaloneBalanceKey(global, "global");
    const templates = options.templates ?? {};
    if (!templates || typeof templates !== "object" || Array.isArray(templates))
        throw new Error("templates 必须是以模板 ID 为键的对象");
    for (const [name, template] of Object.entries(templates)) {
        if (!name.trim())
            throw new Error("template ID 不能为空");
        if (!template || typeof template !== "object" || Array.isArray(template))
            throw new Error(`模板 ${name} 必须是配置对象`);
        rejectStandaloneBalanceKey(template, `templates.${name}`);
    }
    if (options.providers !== undefined) {
        if (!options.providers || typeof options.providers !== "object" || Array.isArray(options.providers))
            throw new Error("providers 必须是以供应商 ID 为键的对象");
        const entries = Object.entries(options.providers);
        const providers = [];
        for (const [id, config] of entries) {
            if (!config || typeof config !== "object" || Array.isArray(config))
                throw new Error("每个 provider 必须是配置对象");
            rejectStandaloneBalanceKey(config, `providers.${id}`);
            if (config.id !== undefined && config.id !== id)
                throw new Error("provider.id 必须与 providers 中的键一致");
            const references = config.templates ?? [];
            if (!Array.isArray(references) || references.some((name) => typeof name !== "string" || !Object.hasOwn(templates, name))) {
                throw new Error(`${id}.templates 必须引用已定义的模板 ID`);
            }
            const { templates: _templates, id: _id, ...provider } = config;
            const inherited = references.reduce((merged, name) => mergeConfig(merged, templates[name]), mergeConfig({}, global));
            const merged = { ...mergeConfig(inherited, provider), id };
            if (merged.enabled === false || (merged.key === undefined && merged.apiKey === undefined)) {
                providers.push(merged);
                continue;
            }
            const configured = migrateCheckinCredentials(merged, id);
            // One provider, one or more Magpie auth accounts. Validate every account
            // and model binding before any credential writes.
            const accounts = providerAccounts(configured, id);
            const keyIds = new Set(accounts.map(({ keyId }) => keyId));
            if (keyIds.size !== accounts.length)
                throw new Error(`${id}: key/pool ID 必须唯一`);
            for (const [model, settings] of Object.entries(configured.models ?? {})) {
                if (!settings || typeof settings !== "object" || settings.keys === undefined)
                    continue;
                const selected = Array.isArray(settings.keys) ? settings.keys : [settings.keys];
                if (selected.some((keyId) => !keyIds.has(keyId)))
                    throw new Error(`${id}.models.${model}.keys 必须引用已定义的 key/pool ID`);
            }
            providers.push(configured);
        }
        if (providers.length > MAX_PROVIDERS)
            throw new Error(`最多支持 ${MAX_PROVIDERS} 个供应商`);
        return providers;
    }
    return [];
}
export async function providerSlot(slot, input, options = {}) {
    const configs = configurations(options);
    // Validate the whole file before any credential writes or registration. Each
    // provider owns its accounts; Magpie keeps account 1 under the provider id
    // and the rest under id#<key id>.
    const prepared = configs.map((config) => {
        if (config.enabled === false)
            return null;
        const id = config.id;
        if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(id))
            throw new Error("provider.id must contain lowercase letters, digits, _ or -");
        const accounts = providerAccounts(config, id).map((account) => {
            const settings = providerSettings(account.config, id);
            // Every account owns its durable session state even when the provider
            // names one stateDir: the first account keeps that directory, the others
            // get a subdirectory named by their key/pool id.
            if (account.authKey !== id)
                settings.stateDir = join(settings.stateDir, account.keyId);
            return { account, settings };
        });
        return { config, id, accounts };
    });
    const summaryProviders = Object.fromEntries(configs.map((config) => [config.id, config]));
    for (const config of configs)
        if (config.enabled !== false)
            resolveSummaryProvider(config.summary, config.id, summaryProviders);
    if (slot >= configs.length)
        return {};
    const entry = prepared[slot];
    if (!entry)
        return {};
    const { config, id, accounts } = entry;
    const first = accounts[0];
    const byKeyId = new Map(accounts.map((held) => [held.account.keyId, held]));
    const accountFor = (auth) => {
        if (auth === undefined || auth === null)
            return first;
        const keyId = auth?.metadata?.autocompact?.keyId;
        if (typeof keyId === "string" && byKeyId.has(keyId))
            return byKeyId.get(keyId);
        const key = auth.key;
        if (typeof key !== "string" || !key)
            return null;
        return accounts.find(({ account }) => providerCredentials(account.config, id).includes(key)) ?? null;
    };
    const style = balanceStyle(config);
    const hasCred = accounts.some(({ account }) => hasCheckinCredential(account.config));
    const balanceConfigured = style === "anyrouter" ? hasCred
        : style !== "none" && accounts.some(({ account }) => providerBalanceCredentials(account.config, id).length > 0);
    const checkinConfigured = config.checkin && hasCred;
    let upstreams = upstreamCache.get(options);
    if (!upstreams) {
        upstreams = new Map();
        upstreamCache.set(options, upstreams);
    }
    // The provider-wide queue is the first account's: foreign summary callers use
    // it, and so does that account, so a summary success also favors its next
    // request. Other accounts keep their own queues.
    for (const provider of prepared)
        if (provider) {
            const candidate = createUpstreamFallback(provider.accounts[0].account.config, provider.id);
            if (upstreams.get(provider.id)?.scope !== candidate.scope)
                upstreams.set(provider.id, candidate);
        }
    let accountUpstreams = accountUpstreamCache.get(options);
    if (!accountUpstreams) {
        accountUpstreams = new Map();
        accountUpstreamCache.set(options, accountUpstreams);
    }
    const upstreamFor = (account) => {
        const candidate = createUpstreamFallback(account.config, id);
        const base = upstreams.get(id);
        if (base?.scope === candidate.scope)
            return base;
        const held = accountUpstreams.get(account.authKey);
        if (held?.scope !== candidate.scope)
            accountUpstreams.set(account.authKey, candidate);
        return accountUpstreams.get(account.authKey);
    };
    const discoverModels = config.models === undefined;
    const enrichMetadata = discoverModels || Array.isArray(config.models);
    // The provider-level declaration is the union of every account's models;
    // each account's provider.models hook narrows it to its own key/pool.
    const declaredModels = discoverModels ? {} : registerModels(modelMap(config.models), first.settings.protocol);
    // Share concurrent lookups, but don't retain completed lists: Magpie's model
    // refresh must observe the current upstream list on every request.
    const discovering = new Map();
    const discover = (account, signal) => {
        if (!discovering.has(account.authKey)) {
            const pending = fetchModels(account.config, upstreamFor(account), signal);
            discovering.set(account.authKey, pending);
            pending.finally(() => { if (discovering.get(account.authKey) === pending)
                discovering.delete(account.authKey); }).catch(() => { });
        }
        return discovering.get(account.authKey);
    };
    const availableModels = (models, account) => {
        let filtered;
        for (const [name, model] of Object.entries(models)) {
            if (model.keys === undefined)
                continue;
            const keys = Array.isArray(model.keys) ? model.keys : [model.keys];
            if (keys.includes(account.keyId))
                continue;
            filtered ??= { ...models };
            delete filtered[name];
        }
        return filtered ?? models;
    };
    async function registeredModels(held, signal) {
        const models = discoverModels ? registerModels(await discover(held.account, signal), held.settings.protocol) : declaredModels;
        if (!enrichMetadata)
            return models;
        const catalog = await loadModelCatalog((config.catalogCacheHours ?? 24) * 3600000);
        return enrichModels(models, config, catalog);
    }
    const checkinHandlers = new Map();
    const checkinFor = (account) => {
        let handler = checkinHandlers.get(account.authKey);
        if (!handler) {
            handler = createProviderCheckin(account.config);
            checkinHandlers.set(account.authKey, handler);
        }
        return handler;
    };
    return {
        async config(cfg) {
            if (typeof input?.client?.auth?.set !== "function")
                throw new Error("Magpie client.auth.set is required for configured keys");
            for (const { account } of accounts) {
                const credential = providerCredentials(account.config, id)[0];
                await input.client.auth.set({ path: { id: account.authKey }, body: { type: "api", key: credential,
                        ...(account.config.name ? { accountId: account.config.name } : {}), metadata: { autocompact: { keyId: account.keyId } } } });
            }
            cfg.provider ??= {};
            const searches = config.enableAlphaSearch === true || config.enableSearch === true;
            const webSocket = config.enableWebSocket === true;
            cfg.provider[id] = { name: config.name ?? id, npm: first.settings.npm, api: first.settings.baseURL, models: declaredModels, searches };
            // Explicit icons take precedence; discovery uses the site root, not the API path.
            const icon = config.icon ?? await discoverFavicon(first.settings.baseURL, config);
            if (icon)
                cfg.provider[id].icon = icon;
            if (webSocket)
                cfg.provider[id].webSocket = true;
            cfg.provider[id].models = await registeredModels(first);
        },
        auth: {
            provider: id,
            methods: [],
            // Balance is display-only and aggregates account balance credentials
            // (OpenAI/Sub2API fall back to API keys), never stale credentials passed
            // by the host's saved login metadata.
            ...(balanceConfigured ? { usage: async (getAuth) => {
                    const held = accountFor(typeof getAuth === "function" ? await getAuth() : undefined);
                    return held ? providerUsage(held.account.config) : { windows: [] };
                } } : {}),
            ...(checkinConfigured ? { checkin: (getAuth, provider) => {
                    if (typeof getAuth !== "function") {
                        if (!hasCheckinCredential(first.account.config))
                            return Promise.resolve({ outcome: "ineligible", message: "此账号未配置签到凭据" });
                        return checkinFor(first.account)(getAuth, provider);
                    }
                    return (async () => {
                        const held = accountFor(await getAuth());
                        if (!held || !hasCheckinCredential(held.account.config))
                            return { outcome: "ineligible", message: "此账号未配置签到凭据" };
                        return checkinFor(held.account)(getAuth, provider);
                    })();
                } } : {}),
            async loader(getAuth) {
                const held = accountFor(typeof getAuth === "function" ? await getAuth() : undefined);
                if (!held)
                    return { baseURL: first.settings.baseURL, async fetch() {
                            return Response.json({ error: { message: "此账号已不在供应商配置中，请刷新供应商模型" } }, { status: 401 });
                        } };
                const settings = held.settings;
                let transport;
                return {
                    baseURL: settings.baseURL,
                    async fetch(input, init) {
                        const request = new Request(input, init);
                        // Do not forward account credentials to a stale or overridden URL.
                        const target = new URL(request.url), base = new URL(settings.baseURL + "/");
                        if (target.origin !== base.origin || !target.pathname.startsWith(base.pathname))
                            return Response.json({ error: { message: "请求地址与当前账号的 Base URL 不匹配，请刷新供应商模型" } }, { status: 400 });
                        let headers = new Headers(request.headers);
                        for (const [key, value] of Object.entries(settings.config.headers ?? {}))
                            headers.set(key, value);
                        headers = accountHeaders(headers, providerCredentials(held.account.config, id)[0], settings.protocol);
                        if (!transport) {
                            const scoped = new Map(upstreams);
                            scoped.set(id, upstreamFor(held.account));
                            transport = createSessionTransport(settings.transportOptions, { stateDir: settings.stateDir, summaryProviders, upstreams: scoped });
                            transport.catch(() => { transport = undefined; });
                        }
                        return (await transport).fetch(id, new Request(request, { headers }));
                    },
                };
            },
        },
        provider: { id, async models(provider, { auth, signal } = {}) {
                const held = accountFor(auth);
                if (!held)
                    return {};
                if (!discoverModels && !Array.isArray(config.models) && provider?.models) {
                    // Host model objects carry no key scope, so filter with our declaration
                    // and keep the host's shape (models.dev extras included where allowed).
                    const allowed = availableModels(declaredModels, held.account);
                    const names = Object.keys(provider.models);
                    if (names.length === Object.keys(allowed).length && names.every((name) => Object.hasOwn(allowed, name)))
                        return provider.models;
                    return Object.fromEntries(Object.entries(provider.models).filter(([name]) => Object.hasOwn(allowed, name)));
                }
                return accountModels({ ...held.settings, models: availableModels(await registeredModels(held, signal), held.account) }, id);
            } },
    };
}
// Magpie sends images through the OpenAI-compatible SDK even when the
// provider's text models use Responses. Only infer IDs for Images API families.
function registerModels(models, protocol) {
    if (protocol === "anthropic")
        return models;
    return Object.fromEntries(Object.entries(models).map(([id, model]) => {
        const output = model.modalities?.output;
        const image = output ? output.includes("image") && !output.includes("text")
            : /(?:^|\/)(?:gpt-image|chatgpt-image|dall-e|imagen|qwen-image|z-image|seedream|flux|stable-diffusion|sdxl|cogview|sensenova-u1)(?:[-.\d:]|$)/i.test(model.id ?? id);
        if (!image)
            return [id, model];
        return [id, { ...model, provider: { ...model.provider, npm: PROTOCOLS.chat.npm },
                modalities: { ...model.modalities, output: output ?? ["image"] } }];
    }));
}
function collectModels(models, body) {
    for (const m of Array.isArray(body.data) ? body.data : []) {
        if (typeof m?.id !== "string" || !m.id.trim())
            continue;
        const output = m.modalities?.output ?? m.output_modalities ?? m.architecture?.output_modalities;
        const kinds = Array.isArray(output) && output.length && output.every((v) => typeof v === "string" && v.trim())
            ? output : m.kind === "image" || m.type === "image" ? ["image"] : undefined;
        models.set(m.id, kinds ? { modalities: { output: kinds } } : {});
    }
}
// A bounded startup request; failures leave registration intact and can be
// retried by Magpie's model refresh. Never include upstream bodies or keys in errors.
async function fetchModels(config, upstream, signal) {
    const timeout = AbortSignal.timeout(8000);
    const headers = new Headers(config.headers ?? {});
    const isPool = Array.isArray(config.key) && config.key.length > 1;
    const models = new Map();
    // 账号池：首先通过 upstream.fetch 获取第一个成功的 key（更新 fallback 队列），
    // 然后为其他 keys 单独尝试，聚合所有成功的 models
    if (isPool) {
        const keys = providerCredentials(config, config.id);
        const bases = providerBaseURLs(config);
        const protocol = protocolOf(config);
        // 第一步：使用 upstream.fetch 获取任意成功的 models（更新 fallback 队列）
        try {
            const response = await upstream.fetch(new URL("models", bases[0]), {
                headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
                ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
            });
            if (response.ok)
                collectModels(models, await response.json());
        }
        catch {
            // Primary fetch 失败，继续尝试其他 keys
        }
        // 第二步：为其他 keys 单独尝试，聚合 models（不影响 fallback 队列）
        // 只有当 keys 多于 1 个时才需要聚合其他 keys 的 models
        if (keys.length > 1) {
            for (const key of keys) {
                for (const base of bases) {
                    try {
                        const keyHeaders = accountHeaders(headers, key, protocol);
                        const response = await fetch(new URL("models", base), {
                            headers: keyHeaders, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                            ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
                            ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
                        });
                        if (response.ok) {
                            collectModels(models, await response.json());
                            break; // 该 key 成功后停止尝试其他 baseURLs
                        }
                        else {
                            await response.body?.cancel().catch(() => { });
                        }
                    }
                    catch {
                        // 该 baseURL 失败，尝试下一个
                    }
                }
            }
        }
        if (models.size === 0)
            throw new Error(`${config.id}: 账号池所有 keys 获取 /models 均失败，请检查上游连接或手动配置 models`);
        return modelMap(Object.fromEntries(models));
    }
    // 单 key 或使用 upstream fallback
    let response;
    try {
        response = await upstream.fetch(new URL("models", providerBaseURLs(config)[0]), {
            headers, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
            ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
        });
    }
    catch (error) {
        const reason = failureCode(error);
        throw new Error(`${config.id}: 获取 /models 失败（${reason}），请检查上游连接或手动配置 models`);
    }
    if (!response.ok)
        throw new Error(`${config.id}: 获取 /models 失败（HTTP ${response.status}）`);
    let body;
    try {
        body = await response.json();
    }
    catch {
        throw new Error(`${config.id}: /models 未返回有效 JSON，请手动配置 models`);
    }
    collectModels(models, body);
    return modelMap(Object.fromEntries(models));
}
