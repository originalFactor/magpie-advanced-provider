import "../../page/telegram-config.js";
import { PROTOCOLS } from "./protocols.ts";
import type { ModelConfig, ModelMap } from "./provider-config.ts";
import type { ProviderUsage } from "./provider-balance.ts";
import { connectService } from "./service-client.ts";
import { ensurePageRelay } from "./page-relay.ts";
import { cleanHeaders, staleMessage, unavailableMessage, type ServiceClient } from "./service-contract.ts";
import type { FetchImpl, JsonObject } from "./types.ts";
import type { WebSocketLike } from "./websocket-frames.ts";

interface HostCredential {
  type: "api";
  key: string;
  accountId?: string;
  metadata: { autocompact: { keyId: string } };
}

export interface HostInput {
  client?: { auth?: { set?(request: { path: { id: string }; body: HostCredential }): unknown } };
}

export interface HostConfig {
  provider?: Record<string, {
    name: string;
    npm: string;
    api: string;
    models: ModelMap;
    searches: boolean;
    passthrough?: boolean;
  }>;
}

interface HostAuth extends JsonObject {
  key?: string;
  metadata?: { autocompact?: JsonObject & { keyId?: string } };
}

type AuthValue = HostAuth | null | undefined;
type GetAuth = () => AuthValue | Promise<AuthValue>;
interface HostModel extends ModelConfig {
  also?: string[];
  providerID?: string;
  api?: { id: string; url: string; npm: string };
  capabilities?: {
    temperature: boolean;
    reasoning: boolean;
    attachment: boolean;
    toolcall: boolean;
    input: Record<string, boolean>;
    output: Record<string, boolean>;
  };
}
type HostModels = Record<string, HostModel>;

export interface ProviderHooks {
  config?(cfg: HostConfig): Promise<void>;
  auth?: {
    provider: string;
    methods: [];
    usage?(getAuth?: GetAuth): Promise<ProviderUsage>;
    loader(getAuth?: GetAuth): Promise<{
      baseURL: string;
      fetch: FetchImpl;
      webSocket?: (input: string | URL, init?: { headers?: HeadersInit; signal?: AbortSignal }) => Promise<WebSocketLike>;
    }>;
  };
  provider?: {
    id: string;
    models(provider?: { models?: HostModels }, options?: { auth?: AuthValue; signal?: AbortSignal }): Promise<HostModels>;
  };
}

// Every slot in one real host process load shares the same lifecycle handshake.
const connections = new WeakMap<object, Promise<ServiceClient>>();

export async function providerSlot(slot: number, input: HostInput, options?: { pagePort?: unknown; _pageServicePort?: unknown }): Promise<ProviderHooks> {
  const key = options ?? input;
  let pending = connections.get(key);
  if (!pending) {
    pending = connectService(globalThis.AutocompactTelegramConfig.pagePort(options?.pagePort));
    connections.set(key, pending);
    const current = pending;
    void pending.catch(() => { if (connections.get(key) === current) connections.delete(key); });
  }
  const client = await pending;
  if (options?._pageServicePort !== undefined) {
    if (typeof options._pageServicePort !== "number") throw new Error("页面代理端口无效");
    await ensurePageRelay(options._pageServicePort, client.origin);
  }
  return createHooks(slot, input, client);
}

class ControlError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const inferencePackages = Object.values(PROTOCOLS).map(({ npm }) => npm);

// Magpie selects the client's wire protocol from the model's primary SDK
// and its top-level "also" list, including models returned by the account hook.
function registerModels(models: ModelMap, npm: string): ModelMap {
  return Object.fromEntries(Object.entries(models).map(([name, model]) => {
    const output = model.modalities?.output;
    const imageOnly = npm !== PROTOCOLS.anthropic.npm && output?.includes("image") && !output.includes("text");
    const primary = imageOnly ? PROTOCOLS.responses.npm : model.provider?.npm ?? npm;
    return [name, {
      ...model,
      ...(imageOnly ? { provider: { ...model.provider, npm: primary } } : {}),
      also: inferencePackages.filter((sdk) => sdk !== primary),
    }];
  }));
}

export function accountModels(settings: { models: ModelMap; baseURL: string; npm?: string }, id: string): HostModels {
  const npm = settings.npm ?? PROTOCOLS.responses.npm;
  const models = registerModels(settings.models, npm);
  return Object.fromEntries(Object.entries(models).map(([key, model]) => [key, {
    ...model,
    id: key, providerID: id, name: model.name,
    api: { id: model.id ?? key, url: settings.baseURL, npm: model.provider?.npm ?? npm },
    cost: model.cost ?? { input: 0, output: 0 }, limit: { context: 0, output: 0, ...model.limit },
    options: model.options ?? {}, headers: model.headers ?? {}, variants: model.variants ?? {},
    capabilities: { temperature: model.temperature ?? true, reasoning: model.reasoning ?? false, attachment: model.attachment ?? false, toolcall: model.tool_call,
      input: Object.fromEntries((model.modalities?.input ?? ["text"]).map((kind) => [kind, true])),
      output: Object.fromEntries((model.modalities?.output ?? ["text"]).map((kind) => [kind, true])) },
  }]));
}

export function createHooks(slot: number, input: HostInput, client: ServiceClient): ProviderHooks {
  const descriptor = client.manifest.slots[slot];
  if (!descriptor) return {};
  const { id, accounts, npm } = descriptor;
  const registrationRevision = client.manifest.registrationRevision;
  const prefix = `/internal/providers/${encodeURIComponent(id)}`;
  const baseURL = client.origin + prefix + "/v1";
  const base = new URL(baseURL + "/");
  const reference = (keyId: string) => `advanced-provider:${id}:${keyId}`;
  const byKeyId = new Map(accounts.map((account) => [account.keyId, account]));
  const byReference = new Map(accounts.map((account) => [reference(account.keyId), account]));
  const accountFor = (auth: AuthValue) => {
    if (auth === undefined || auth === null) return accounts[0];
    const metadata = auth.metadata?.autocompact;
    if (metadata && Object.hasOwn(metadata, "keyId")) return typeof metadata.keyId === "string" ? byKeyId.get(metadata.keyId) : undefined;
    return typeof auth.key === "string" ? byReference.get(auth.key) : undefined;
  };
  const accountPath = (keyId: string) => prefix + "/accounts/" + encodeURIComponent(keyId);
  async function control<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    headers.set("x-service-registration", registrationRevision);
    let response: Response;
    try { response = await client.request(new Request(client.origin + path, { ...init, headers })); }
    catch { throw new Error(unavailableMessage); }
    let body: { error?: { code?: string; message?: string } };
    try { body = await response.json(); }
    catch { throw new Error(unavailableMessage); }
    if (response.ok) return body as T;
    if (response.status === 409 && body.error?.code === "stale_configuration") throw new ControlError("stale_configuration", staleMessage);
    if (body.error?.code === "discovery_failed" && typeof body.error.message === "string") throw new ControlError("discovery_failed", body.error.message);
    // Only errors explicitly classified by our service may reach the host.
    const messages: Record<string, string> = {
      unknown_account: "账号不存在", not_found: "接口不存在", method_not_allowed: "请求方法不支持",
      too_large: "请求过大", invalid_json: "请求无效", provider_failure: "供应商请求失败",
    };
    const code = body.error?.code;
    throw new ControlError(code ?? "unavailable", code && messages[code] || unavailableMessage);
  }
  return {
    async config(cfg) {
      // Check the captured revision before touching host credentials or config.
      let registration: { models: ModelMap } = { models: {} };
      let discoveryError: ControlError | undefined;
      try { registration = await control(prefix + "/registration", { signal: AbortSignal.timeout(15_000) }); }
      catch (error) {
        if (!(error instanceof ControlError) || error.code !== "discovery_failed") throw error;
        discoveryError = error;
      }
      if (typeof input?.client?.auth?.set !== "function") throw new Error("Magpie client.auth.set is required for configured keys");
      const auth = input.client.auth;
      let next = 0;
      const register = async () => {
        while (next < accounts.length) {
          const account = accounts[next++];
          await auth.set!({ path: { id: account.authKey }, body: {
            type: "api", key: reference(account.keyId), ...(account.name ? { accountId: account.name } : {}),
            metadata: { autocompact: { keyId: account.keyId } },
          } });
        }
      };
      await Promise.all(Array.from({ length: Math.min(accounts.length, 8) }, register));
      cfg.provider ??= {};
      cfg.provider[id] = { name: descriptor.name, npm, api: baseURL,
        models: registerModels(registration.models, npm), searches: descriptor.searches,
        passthrough: true };
      if (discoveryError) throw discoveryError;
    },
    auth: {
      provider: id,
      methods: [],
      async usage(getAuth?: GetAuth): Promise<ProviderUsage> {
        const account = accountFor(typeof getAuth === "function" ? await getAuth() : undefined);
        return account ? control(accountPath(account.keyId) + "/usage") : { windows: [] };
      },
      async loader(getAuth) {
        const account = accountFor(typeof getAuth === "function" ? await getAuth() : undefined);
        return {
          baseURL,
          async webSocket(input, init) {
            if (!account) throw new Error("此账号已不在供应商配置中，请刷新供应商模型");
            const target = new URL(String(input));
            if (target.origin !== base.origin || target.username || target.password || !target.pathname.startsWith(base.pathname)) {
              throw new Error("请求地址与当前账号的 Base URL 不匹配，请刷新供应商模型");
            }
            const url = new URL(client.origin + accountPath(account.keyId) + "/v1/");
            url.pathname += target.pathname.slice(base.pathname.length);
            url.search = target.search;
            const headers = cleanHeaders(new Headers(init?.headers ?? {}));
            headers.set("x-service-registration", registrationRevision);
            if (!client.connectWebSocket) throw new Error(unavailableMessage);
            try { return await client.connectWebSocket(url.href, headers, init?.signal); }
            catch (error) { throw error instanceof Error && error.message === unavailableMessage ? error : new Error(unavailableMessage); }
          },
          async fetch(input, init) {
            if (!account) return Response.json({ error: { message: "此账号已不在供应商配置中，请刷新供应商模型" } }, { status: 401 });
            const request = new Request(input, init);
            const target = new URL(request.url);
            if (target.origin !== base.origin || target.username || target.password || !target.pathname.startsWith(base.pathname)) {
              return Response.json({ error: { message: "请求地址与当前账号的 Base URL 不匹配，请刷新供应商模型" } }, { status: 400 });
            }
            const url = new URL(client.origin + accountPath(account.keyId) + "/v1/");
            url.pathname += target.pathname.slice(base.pathname.length);
            url.search = target.search;
            const headers = cleanHeaders(request.headers);
            headers.delete("origin");
            headers.delete("referer");
            headers.set("x-service-registration", registrationRevision);
            const forwarded = new Request(url, {
              method: request.method, headers, signal: request.signal, redirect: "error", credentials: "omit",
              ...(request.body ? { body: request.body, duplex: "half" } : {}),
            } as RequestInit);
            try { return await client.request(forwarded); }
            catch { throw new Error(unavailableMessage); }
          },
        };
      },
    },
    provider: { id, async models(provider, { auth, signal } = {}) {
      const account = accountFor(auth);
      if (!account) return {};
      const models = await control<ModelMap>(accountPath(account.keyId) + "/models", { signal });
      if (descriptor.manualModels && provider?.models) {
        // Preserve the host's SDK shape while filtering by service-owned scope.
        const entries = Object.entries(provider.models);
        if (account.npm) {
          const sdk = account.npm;
          return Object.fromEntries(entries.filter(([name]) => Object.hasOwn(models, name)).map(([name, model]) => {
            const primary = models[name].provider?.npm ?? sdk;
            return [name, { ...model, provider: { ...model.provider, npm: primary },
              ...(model.api ? { api: { ...model.api, npm: primary } } : {}),
              also: inferencePackages.filter((pkg) => pkg !== primary) }];
          }));
        }
        if (entries.every(([name]) => Object.hasOwn(models, name))) return provider.models;
        return Object.fromEntries(entries.filter(([name]) => Object.hasOwn(models, name)));
      }
      return accountModels({ models, baseURL, npm: account.npm ?? npm }, id);
    } },
  };
}
