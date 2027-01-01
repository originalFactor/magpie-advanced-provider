import { inferenceProtocol, selectProtocol } from "./protocols.ts";
import { parseInferenceRequest, encodeInferenceRequest, TranslationError } from "./protocol-translate.ts";
import { readText } from "./session-http.ts";
import { bodyError } from "./balance/sdk.ts";
import { providerIR, ProjectedRequest } from "./codex-ir.ts";
import { applyHeaderOverrides } from "./session-identity.ts";
import { outboundHeaders, parseGateway } from "./gateway-fields.ts";
import { RefreshCache } from "./refresh-cache.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import "../page/checkin-cron.ts";
import "../../page/telegram-config.js";
import { providerSettings, providerStateDir, balanceStyle, providerBalanceCredentials, hasCheckinCredential, modelMap, providerBaseURLs, accountHeaders, providerCredentials, providerAccounts, resolveSummaryProvider, protocolOf } from "./provider-config.ts";
import { ProviderCapabilities, type CapabilityRecord } from "./provider-capabilities.ts";
import type { ModelConfig, ModelMap, ProviderAccount, ProviderConfig } from "./provider-config.ts";
import { createUpstreamFallback, type UpstreamFallback } from "./upstream-fallback.ts";
import { createUpstreamWebSocket, type UpstreamWebSocket } from "./upstream-websocket.ts";
import { createSessionTransport, type SessionTransport } from "./session-transport.ts";
import { createCodexFetch } from "./codex-fetch.ts";
import { proxySecrets } from "./provider-proxy.ts";
import { createCatalogCache, enrichModels, loadModelCatalog } from "./model-metadata.ts";
import { providerUsage, type ProviderUsage } from "./provider-balance.ts";
import { createProviderCheckin, type ProviderCheckin, type SaveCheckinCredential } from "./provider-checkin.ts";
import { cleanHeaders, modelHeader, type ProviderDescriptor } from "./service-contract.ts";
import type { TelegramBinding } from "./telegram/client.ts";
import { presets } from "./checkin/registry.ts";
import { CheckinScheduler, type ScheduledCheckin } from "./checkin/scheduler.ts";
import { checkinCheckpointFile, parseCheckinStatus, writeCheckinStatus } from "./checkin/status.ts";
import { failureCode } from "./diagnostics.ts";
import { FailureTrace, failureTrace } from "./failure-trace.ts";
import { RequestHistoryStore, type FailureHistoryRecord, type RequestHistoryBucket, type RequestHistoryRecord } from "./request-history.ts";
import type { CheckinResult } from "./checkin/types.ts";
import type { JsonObject, Protocol } from "./types.ts";
import { applyTakeoverMappings, parseTakeoverRouting, effectiveRouteOrder, publicModelId, takeoverStateDir } from "./takeover-config.ts";
import { TakeoverRouter, jsonError, publicTakeoverModel, type TakeoverProviderView } from "./takeover-router.ts";

const checkinCron = globalThis.AutocompactCheckinCron;

export interface ProviderOptions extends JsonObject {
  version?: number;
  catalogCacheHours?: number;
  requestHistoryHours?: number;
  defaultTemplate?: JsonObject;
  telegramAccounts?: TelegramAccounts;
  takeoverRouting?: JsonObject;
  templates?: JsonObject;
  providers?: JsonObject;
}

type NamedConfig = ProviderConfig & { id: string };

// Magpie requires one module export per auth/provider hook pair.
export const MAX_PROVIDERS = 64;

const KEY_TRANSPORT_LIMIT = 64;
const OVERVIEW_USAGE_CONCURRENCY = 4;

function createLimiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
    try { return await task(); }
    finally { release(); }
  };
}

function mergeConfig(target: JsonObject, source: JsonObject, root = true): JsonObject {
  for (const [key, value] of Object.entries(source)) {
    if (root && key === "headers" && value && typeof value === "object" && !Array.isArray(value)) {
      const headers = { ...target.headers };
      for (const [name, entry] of Object.entries(value)) headers[name.toLowerCase()] = entry;
      target.headers = headers;
      continue;
    }
    if (!(root && key === "balance") && value && typeof value === "object" && !Array.isArray(value)
      && target[key] && typeof target[key] === "object" && !Array.isArray(target[key])) {
      target[key] = mergeConfig({ ...target[key] }, value, false);
    } else target[key] = value;
  }
  return target;
}

function migrateCheckinCredentials(config: NamedConfig, id: string): NamedConfig {
  const checkin: JsonObject | false | undefined = config.checkin;
  if (!checkin || typeof checkin !== "object" || Array.isArray(checkin)
    || (!Object.hasOwn(checkin, "credential") && !Object.hasOwn(checkin, "credentials"))) return config;

  const credentials = Object.hasOwn(checkin, "credentials") ? Array.isArray(checkin.credentials)
    ? checkin.credentials.map((value) => typeof value === "string" ? value.trim() : value) : null
    : typeof checkin.credential === "string" ? [checkin.credential] : null;
  if (!Array.isArray(credentials) || !credentials.length
    || credentials.some((value) => typeof value !== "string" || !value.trim())) {
    throw new Error(`${id}.checkin.credential(s) 无法迁移：请提供有效的签到凭据`);
  }

  const source = config.key ?? config.apiKey;
  const entries = Array.isArray(source) ? source : source === undefined ? [] : [source];
  if (!entries.length) throw new Error(`${id}.checkin.credential(s) 无法迁移：请先配置 API key`);
  const needsMigration = entries.some((entry) => typeof entry === "string" || !entry || typeof entry !== "object" || entry.cred === undefined);
  if (needsMigration && credentials.length > 1 && credentials.length !== entries.length) {
    throw new Error(`${id}.checkin.credentials 数量必须为 1 或与 API key 账号数量一致，才能自动迁移`);
  }
  const migratedEntries = entries.map((entry, index) => {
    const credential = credentials.length === 1 ? credentials[0] : credentials[index];
    if (typeof entry === "string") return { key: entry, cred: credential };
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    return entry.cred === undefined ? { ...entry, cred: credential } : entry;
  });
  const key = Array.isArray(source) ? migratedEntries : migratedEntries[0];
  const migratedCheckin = { ...checkin };
  delete migratedCheckin.credential;
  delete migratedCheckin.credentials;
  return { ...config, key, ...(config.apiKey === undefined ? {} : { apiKey: key }), checkin: migratedCheckin as ProviderConfig["checkin"] };
}

export function configurations(options: ProviderOptions = {}): NamedConfig[] {
  return mergeProviders(options);
}

function mergeProviders(options: ProviderOptions, expanded?: Map<string, ProviderAccount[]>): NamedConfig[] {
  if (Object.hasOwn(options, "provider")) throw new Error("顶层 provider 配置已移除，请迁移到 providers: { \"供应商 ID\": { ... } }");
  const defaults = options.defaultTemplate === undefined ? {} : options.defaultTemplate;
  if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) throw new Error("defaultTemplate 必须是配置对象");
  const problem = globalThis.AutocompactTelegramConfig.problem(options.telegramAccounts);
  if (problem) throw new Error(problem);
  const rejectTelegram = (layer: JsonObject) => {
    if (Object.hasOwn(layer, "telegramAccounts")) throw new Error("telegramAccounts 只能配置在顶层");
  };
  const hours = options.catalogCacheHours;
  if (hours !== undefined && (!Number.isSafeInteger(hours) || hours < 0 || hours > 8760)) throw new Error("catalogCacheHours 必须是 0–8760 的整数");
  const historyHours = options.requestHistoryHours;
  if (historyHours !== undefined && (!Number.isSafeInteger(historyHours) || historyHours < 1 || historyHours > 8760)) throw new Error("requestHistoryHours 必须是 1–8760 的整数");
  const rejectGlobalFields = (layer: JsonObject, path: string) => {
    if (Object.hasOwn(layer, "protocols")) throw new Error(`${path}.protocols 请配置在 API key 账号或账号池内`);
    if (Object.hasOwn(layer, "catalogCacheHours")) throw new Error(path + ".catalogCacheHours 只能配置在顶层");
    if (Object.hasOwn(layer, "requestHistoryHours")) throw new Error(path + ".requestHistoryHours 只能配置在顶层");
    if (Object.hasOwn(layer, "takeoverRouting")) throw new Error(`${path}.takeoverRouting 只能配置在顶层`);
  };
  rejectTelegram(defaults);
  rejectGlobalFields(defaults, "defaultTemplate");
  if (defaults.gateway !== undefined) parseGateway(defaults.gateway);
  const rejectStandaloneBalanceKey = (config: JsonObject, path: string) => {
    if (Object.hasOwn(config, "balance_key")) throw new Error(`${path}.balance_key 已移除，请移入 API key 账号对象，与 cred 同级，值为令牌或 JSON 字符串`);
  };
  function validateSchedule(config: JsonObject, path: string): void {
    if (config.checkinCron !== undefined && !checkinCron.compile(config.checkinCron)) throw new Error(`${path}.checkinCron ${checkinCron.invalidMessage}`);
  }
  rejectStandaloneBalanceKey(defaults, "defaultTemplate");
  validateSchedule(defaults, "defaultTemplate");
  const templates = options.templates ?? {};
  if (!templates || typeof templates !== "object" || Array.isArray(templates)) throw new Error("templates 必须是以模板 ID 为键的对象");
  for (const [name, template] of Object.entries(templates)) {
    if (!name.trim()) throw new Error("template ID 不能为空");
    if (!template || typeof template !== "object" || Array.isArray(template)) throw new Error(`模板 ${name} 必须是配置对象`);
    rejectTelegram(template);
    rejectGlobalFields(template, `templates.${name}`);
    if (template.gateway !== undefined) parseGateway(template.gateway);
    rejectStandaloneBalanceKey(template, `templates.${name}`);
    validateSchedule(template, `templates.${name}`);
  }
  if (options.providers !== undefined) {
    if (!options.providers || typeof options.providers !== "object" || Array.isArray(options.providers)) throw new Error("providers 必须是以供应商 ID 为键的对象");
    const entries = Object.entries(options.providers);
    const providers: NamedConfig[] = [];
    for (const [id, config] of entries) {
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("每个 provider 必须是配置对象");
      rejectTelegram(config);
      rejectGlobalFields(config, `providers.${id}`);
      rejectStandaloneBalanceKey(config, `providers.${id}`);
      if (config.enabled !== false) validateSchedule(config, `providers.${id}`);
      if (config.id !== undefined && config.id !== id) throw new Error("provider.id 必须与 providers 中的键一致");
      const references = config.templates ?? [];
      if (!Array.isArray(references) || references.some((name) => typeof name !== "string" || !Object.hasOwn(templates, name))) {
        throw new Error(`${id}.templates 必须引用已定义的模板 ID`);
      }
      const { templates: _templates, id: _id, ...provider } = config;
      const inherited = references.reduce((merged, name) => mergeConfig(merged, templates[name]), mergeConfig({}, defaults));
      const merged: NamedConfig = { ...mergeConfig(inherited, provider), id };
      if (merged.enabled === false || (merged.key === undefined && merged.apiKey === undefined)) { providers.push(merged); continue; }
      const configured = migrateCheckinCredentials(merged, id);
      // One provider, one or more Magpie auth accounts. Validate every account
      // and model binding before any credential writes.
      const accounts = providerAccounts(configured, id);
      expanded?.set(id, accounts);
      const keyIds = new Set(accounts.map(({ keyId }) => keyId));
      if (keyIds.size !== accounts.length) throw new Error(`${id}: key/pool ID 必须唯一`);
      for (const [model, settings] of Object.entries<ModelConfig | string>(configured.models ?? {})) {
        if (!settings || typeof settings !== "object" || settings.keys === undefined) continue;
        const selected = Array.isArray(settings.keys) ? settings.keys : [settings.keys];
        if (selected.some((keyId) => !keyIds.has(keyId))) throw new Error(`${id}.models.${model}.keys 必须引用已定义的 key/pool ID`);
      }
      providers.push(configured);
    }
    if (providers.length > MAX_PROVIDERS) throw new Error(`最多支持 ${MAX_PROVIDERS} 个供应商`);
    return providers;
  }
  return [];
}

function telegramFor(config: ProviderConfig, registry?: TelegramAccounts): TelegramBinding | undefined {
  if (!registry || !config.checkin) return;
  const id = config.checkin.type !== "preset" ? config.cred?.trim()
    : presets.get(config.checkin.preset)!.metadata.telegram ? config.telegramAccount : undefined;
  if (id && registry.accounts.includes(id)) return {
    id, apiId: registry.apiId, apiHash: registry.apiHash,
    savedSession: () => registry.sessions && Object.hasOwn(registry.sessions, id) ? registry.sessions[id] : undefined,
  };
}

export const virtualPoolKeyId = (keyId: string, slot: number) => `${keyId}~${slot}`;
export function parseVirtualPoolKeyId(value: string) {
  const match = /^([a-z0-9][a-z0-9_-]*)~(0|[1-9][0-9]*)$/.exec(value);
  return match ? { keyId: match[1], slot: Number(match[2]) } : undefined;
}

function poolMembers(account: ProviderAccount): ProviderAccount[] {
  if (!Array.isArray(account.config.key)) return [];
  return providerCredentials(account.config, account.config.id).map((key, slot) => {
    const binding = account.config.credentialBindings.find(entry => entry.key === key)!;
    const keyId = virtualPoolKeyId(account.keyId, slot);
    return { ...account, keyId, config: { ...account.config, keyId, key, apiKey: undefined, credentialBindings: [binding],
      name: `${account.config.name ?? account.keyId} · Key ${slot + 1}`, cred: binding.cred, accountBalanceKey: binding.balance_key } };
  });
}

export function resolveVirtualPoolAccount(config: ProviderConfig, id: string, virtualId: string) {
  const parsed = parseVirtualPoolKeyId(virtualId);
  if (!parsed) return undefined;
  const account = providerAccounts(config, id).find(entry => entry.keyId === parsed.keyId);
  return account && poolMembers(account)[parsed.slot];
}

export class DiscoveryError extends Error {
  readonly previewMessage: string;

  constructor(message: string, detail?: string) {
    super(message);
    this.previewMessage = detail ? message + "：" + detail : message;
  }
}

export interface ProviderRuntime {
  /** Service-internal comparison only; may contain implicit account identities. */
  readonly registrationShape: string;
  slots: (ProviderDescriptor | null)[];
  activate(): void;
  retire(): Promise<void>;
  registration(id: string, signal: AbortSignal): Promise<{ models: ModelMap }>;
  models(id: string, keyId: string, signal: AbortSignal): Promise<ModelMap>;
  previewModels(id: string, signal?: AbortSignal, force?: boolean, refreshCatalog?: boolean): Promise<ModelMap>;
  hasAccount(id: string, keyId: string): boolean;
  usage(id: string, keyId: string, force?: boolean): Promise<ProviderUsage>;
  checkin(id: string, keyId: string, provider?: unknown): Promise<CheckinResult>;
  overview(): Promise<{ providerId: string; providerName: string; keyId: string; accountName: string; history: RequestHistoryBucket[]; checkin: { enabled: boolean; eligible: boolean; result?: CheckinResult } ; usage: ProviderUsage; balanceEnabled?: boolean }[]>;
  failures?(): Promise<FailureHistoryRecord[]>;
  requests?(): Promise<RequestHistoryRecord[]>;
  capabilities(id: string): Promise<CapabilityRecord[]>;
  removeCapability(id: string, capabilityId: string): Promise<void>;
  forward(id: string, keyId: string, request: Request): Promise<Response>;
  takeoverCatalog?(): Promise<Record<string, { sourceAlias: string; providers: string[]; protocols: string[]; protocol: Protocol }>>;
}

interface RuntimeProvider {
  descriptor: ProviderDescriptor;
  registration(signal: AbortSignal): Promise<{ models: ModelMap }>;
  models(keyId: string, signal: AbortSignal): Promise<ModelMap>;
  rawModels(keyId: string, signal?: AbortSignal, force?: boolean, refreshCatalog?: boolean): Promise<ModelMap>;
  previewModels(signal?: AbortSignal, force?: boolean, refreshCatalog?: boolean): Promise<ModelMap>;
  hasAccount(keyId: string): boolean;
  usage(keyId: string, force?: boolean): Promise<ProviderUsage>;
  checkin(keyId: string, provider?: unknown): Promise<CheckinResult>;
  overview(): Promise<{ keyId: string; accountName: string; history: RequestHistoryBucket[]; checkin: { enabled: boolean; eligible: boolean; result?: CheckinResult }; usage: ProviderUsage; balanceEnabled?: boolean }[]>;
  failures?(): Promise<FailureHistoryRecord[]>;
  forward(keyId: string, request: Request): Promise<Response>;
  forwardWithKey(keyId: string, key: string, request: Request): Promise<Response>;
}

function sameHeaders(left: Headers, right: Headers): boolean {
  for (const [name, value] of left) if (right.get(name) !== value) return false;
  for (const [name, value] of right) if (left.get(name) !== value) return false;
  return true;
}

function publicModels(models: ModelMap): ModelMap {
  return Object.fromEntries(Object.entries(models).map(([alias, { keys, headers, ...model }]) => [alias,
    headers && Object.keys(headers).length ? { ...model, headers: { [modelHeader]: encodeURIComponent(alias) } } : model]));
}

function cacheIdentity(kind: "balance" | "models", account: ProviderAccount) {
  const { config, keyId } = account;
  const scope: unknown[] = [config.id, keyId, providerBaseURLs(config), config.protocol, config.key, config.headers,
    config.useCodexTls, config.http1Only, config.rejectUnauthorized, config.proxy];
  if (kind === "balance") scope.push(config.balance, config.balanceUseWafer, providerBalanceCredentials(config, config.id));
  return kind + "-v1-" + createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

function decodeModels(value: unknown): ModelMap {
  // Discovery only supplies IDs and output modalities. Never restore headers or routing overrides.
  const models = new Map<string, ModelConfig>();
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid models");
  for (const [id, model] of Object.entries(value)) {
    if (!model || model.name !== id || model.tool_call !== true) throw new Error("invalid model");
    const output = model.modalities?.output;
    if (output !== undefined && (!Array.isArray(output) || !output.every((kind: unknown) => typeof kind === "string"))) {
      throw new Error("invalid modalities");
    }
    models.set(id, output ? { modalities: { output } } : {});
  }
  return modelMap(Object.fromEntries(models));
}

function decodeUsage(value: unknown): ProviderUsage {
  const usage = value as ProviderUsage;
  if (!Array.isArray(usage?.windows) || usage.windows.length !== 1 || !Number.isFinite(usage.windows[0]?.balance)
    || !Array.isArray(usage.results) || !usage.results.length || usage.results.some(item => !Number.isFinite(item?.balance))) {
    throw new Error("invalid balance");
  }
  return { windows: [{ name: "余额", balance: usage.windows[0].balance, aside: true }],
    results: usage.results.map(({ balance }, index) => ({ id: "key-" + (index + 1), balance })) };
}

export function prepareRuntime(options: ProviderOptions, runtimeOptions: {
  requestHistoryFile?: string;
  saveCheckinCredential?: (account: ProviderAccount, ...args: Parameters<SaveCheckinCredential>) => Promise<void>;
} = {}): ProviderRuntime {
  const expanded = new Map<string, ProviderAccount[]>();
  const configs = mergeProviders(options, expanded);
  const requestHistory = runtimeOptions.requestHistoryFile ? new RequestHistoryStore(runtimeOptions.requestHistoryFile, options.requestHistoryHours) : undefined;
  const capabilityStores = new Map(configs.map(config => [config.id, new ProviderCapabilities(providerStateDir(config, config.id), config.id)]));
  const takeoverConfig = parseTakeoverRouting(options.takeoverRouting);
  if (takeoverConfig.enabled && configs.some((config) => config.id === takeoverConfig.provider.id)) {
    throw new Error(`公开供应商 ID ${takeoverConfig.provider.id} 与上游供应商重复，请修改其中一个 ID`);
  }
  const registry: TelegramAccounts | undefined = options.telegramAccounts;
  const checkinHandlers = new Map<string, ProviderCheckin>();
  const checkinCredentials = new Map<string, string>();
  const checkinKey = (account: ProviderAccount) => account.config.id + "\0" + account.keyId;
  const currentCheckinAccount = (account: ProviderAccount): ProviderAccount => {
    const cred = checkinCredentials.get(checkinKey(account));
    return cred === undefined ? account : { ...account, config: { ...account.config, cred } };
  };
  const checkinFor = (account: ProviderAccount) => {
    const key = checkinKey(account);
    let handler = checkinHandlers.get(key);
    if (!handler) {
      const save = runtimeOptions.saveCheckinCredential;
      handler = createProviderCheckin(account.config, telegramFor(account.config, registry), save && (async (previous, value, signal) => {
        await save(account, previous, value, signal);
        checkinCredentials.set(key, value);
      }));
      checkinHandlers.set(key, handler);
    }
    return handler;
  };
  // Validate the whole file before any credential writes or registration. Each
  // provider owns its accounts; Magpie keeps account 1 under the provider id
  // and the rest under id#<key id>.
  const prepared = configs.map((config) => {
    const gateway = { ...parseGateway(config.gateway), stripSubagent: config.stripSubagent, useCodexHeaders: config.useCodexHeaders };
    if (config.enabled === false) return null;
    const id = config.id;
    if (typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(id)) throw new Error("provider.id must contain lowercase letters, digits, _ or -");
    const configured = expanded.get(id) ?? providerAccounts(config, id);
    const supported = new Set(configured.flatMap((account) => account.protocols));
    const accounts = configured.map((account) => {
      const endpoints = new Map(account.protocols.map((protocol) => {
        const endpointConfig = { ...account.config, protocol };
        const settings = providerSettings(endpointConfig, id, supported);
        if (account.authKey !== id) settings.stateDir = join(settings.stateDir, account.keyId);
        // URL, authentication, fallback and session transport must agree on the same protocol.
        const endpoint = { config: endpointConfig, settings, upstream: createUpstreamFallback(endpointConfig, id),
          transport: undefined as Promise<SessionTransport> | undefined, keyTransports: new Map<string, Promise<SessionTransport>>() };
        return [protocol, endpoint] as const;
      }));
      const primary = endpoints.get(account.protocols[0])!;
      return { account, endpoints, primary, settings: primary.settings, translator: undefined as TakeoverRouter | undefined };
    });
    return { config, id, accounts, gateway, supported };
  });
  const summaryProviders = Object.fromEntries(configs.map((config) => [config.id, config]));
  for (const config of configs) if (config.enabled !== false) {
    resolveSummaryProvider(config.summary, config.id, summaryProviders, config.compactionMode, config.maxRequests ? config.sessionRotationFormat : undefined);
  }
  const jobs: ScheduledCheckin[] = [];
  const schedules = new Map<string, ScheduledCheckin["matches"]>();
  const scheduledCheckinResults = new Map<string, Map<string, CheckinResult>>();
  const checkinBaseURLs = new Map<string, string>();
  const nextCheckinAt = (expression: string) => {
    const matches = checkinCron.compile(expression);
    if (!matches) return undefined;
    const now = Date.now();
    const end = now + 400 * 24 * 60 * 60 * 1000;
    for (let minute = Math.floor(now / 60_000) + 1; minute * 60_000 <= end; minute++) {
      if (matches(new Date(minute * 60_000))) return minute * 60_000;
    }
    return undefined;
  };
  for (const provider of prepared) {
    if (!provider) continue;
    for (const { account: parent, settings } of provider.accounts) checkinBaseURLs.set(provider.id + "\0" + parent.keyId, settings.baseURL);
    if (!provider.config.checkin) continue;
    const expression = provider.config.checkinCron ?? checkinCron.defaultExpression;
    const providerResults = scheduledCheckinResults.get(provider.id) ?? new Map<string, CheckinResult>();
    scheduledCheckinResults.set(provider.id, providerResults);
    for (const { account: parent, settings } of provider.accounts) {
      // Existing explicit pool credentials retain their scheduled binding. Pools
      // without one schedule each eligible member independently.
      const scheduledAccounts = Array.isArray(parent.config.key) && !hasCheckinCredential(parent.config) ? poolMembers(parent) : [parent];
      for (const account of scheduledAccounts) {
        if (!hasCheckinCredential(account.config)) continue;
        let matches = schedules.get(expression);
        if (!matches) {
          matches = checkinCron.compile(expression)!;
          schedules.set(expression, matches);
        }
        jobs.push({ account, baseURL: settings.baseURL, matches, checkin: checkinFor(account), currentAccount: () => currentCheckinAccount(account),
          nextAt: () => nextCheckinAt(expression),
          onResult: (result) => providerResults.set(account.keyId, result) });
      }
    }
  }
  const failureSecrets = new Set<string>();
  if (requestHistory) for (const entry of prepared) if (entry) for (const { account } of entry.accounts) {
    for (const key of providerCredentials(account.config, entry.id)) failureSecrets.add(key);
    for (const secret of proxySecrets(account.config.proxy)) failureSecrets.add(secret);
  }
  const upstreams = new Map<string, UpstreamFallback>();
  for (const entry of prepared) if (entry) upstreams.set(entry.id, entry.accounts[0].primary.upstream);
  // One pool per provider: connections are laned by credential, so accounts,
  // forced keys and summary routes to that provider share it safely.
  const webSockets = new Map<string, UpstreamWebSocket>();
  for (const entry of prepared) {
    if (entry?.config.enableWebSocket === true && entry.supported.has("responses"))
      webSockets.set(entry.id, createUpstreamWebSocket({ capabilities: capabilityStores.get(entry.id), useCodexTls: entry.config.useCodexTls, proxy: entry.config.proxy }));
  }
  const providers = new Map<string, RuntimeProvider>();
  const stop = new AbortController();
  let sharedCatalog: ReturnType<typeof loadModelCatalog.entry> | undefined;
  const caches: { settle(): Promise<void> }[] = [];
  const unsubscribe: (() => void)[] = [];
  function track<T>(entry: RefreshCache<T>, models: boolean) {
    caches.push(entry);
    if (models && takeoverConfig.enabled) unsubscribe.push(entry.subscribe(() => takeoverRouter?.invalidateCatalog()));
    return entry;
  }
  let activated = false;
  const usageLimit = createLimiter(OVERVIEW_USAGE_CONCURRENCY);
  const modelLimit = createLimiter(8);
  const runtimeProviders = prepared.map((entry) => entry ? prepareProvider(entry, scheduledCheckinResults.get(entry.id) ?? new Map()) : null);
  runtimeProviders.forEach((provider) => { if (provider) providers.set(provider.descriptor.id, provider); });
  let takeoverRouter: TakeoverRouter | undefined;
  let slots: (ProviderDescriptor | null)[] = runtimeProviders.map((provider) => provider?.descriptor ?? null);
  if (takeoverConfig.enabled) {
    const entries = prepared.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const order = effectiveRouteOrder(takeoverConfig, entries.map((entry) => entry.id));
    const views: TakeoverProviderView[] = order.map((id) => {
      const index = prepared.findIndex((entry) => entry?.id === id);
      const entry = prepared[index]!;
      const runtime = runtimeProviders[index]!;
      return {
        id: entry.id, name: entry.config.name ?? entry.id,
        config: entry.config, gateway: entry.gateway,
        accounts: entry.accounts.map(({ account }) => {
          const raw: unknown = account.config.key;
          const keys: string[] = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : typeof raw === "string" ? [raw] : [];
          return {
            keyId: account.keyId, authKey: account.authKey, keys, protocols: account.protocols,
            models: (signal, force, refreshCatalog) => runtime.rawModels(account.keyId, signal, force, refreshCatalog),
            forward: (key: string, request: Request) => runtime.forwardWithKey(account.keyId, key, request),
          };
        }),
      };
    });
    takeoverRouter = new TakeoverRouter({ config: takeoverConfig, providers: views, stateDir: takeoverStateDir(), failureSink: requestHistory });
    const router = takeoverRouter;
    providers.set(router.descriptor.id, {
      descriptor: router.descriptor,
      registration: (signal) => router.registration(signal),
      models: (_keyId, signal) => router.models(signal),
      rawModels: () => router.models(),
      previewModels: (signal) => router.models(signal),
      hasAccount: () => false,
      usage: async () => ({ windows: [] }),
      checkin: async () => ({ outcome: "inactive", message: "接管路由模式不提供供应商签到" }),
      overview: async () => [],
      forward: (_keyId, request) => router.forward(request),
      forwardWithKey: (_keyId, _key, request) => router.forward(request),
    });
    slots = [router.descriptor];
  }

  function prepareProvider({ config, id, accounts, gateway }: NonNullable<typeof prepared[number]>,
    scheduledCheckinResults: Map<string, CheckinResult>): RuntimeProvider {
    const first = accounts[0];
    const byKeyId = new Map(accounts.map((held) => [held.account.keyId, held]));
    const descriptor: ProviderDescriptor = {
      id, name: config.name ?? id, npm: first.settings.npm,
      searches: config.enableSearch === true,
      manualModels: config.models !== undefined && !Array.isArray(config.models),
      usage: balanceStyle(config) !== "none" && accounts.some(({ account }) => providerBalanceCredentials(account.config, id).length > 0),
      accounts: accounts.map(({ account: { keyId, authKey, config: { name } }, settings }) => ({ keyId, authKey, ...(name ? { name } : {}),
        ...(settings.npm !== first.settings.npm ? { npm: settings.npm } : {}) })),
    };
    const discoverModels = config.models === undefined;
    const enrichMetadata = discoverModels || Array.isArray(config.models);
    // The provider-level declaration is the union of every account's models;
    // each account's provider.models hook narrows it to its own key/pool.
    const declaredModels: ModelMap = discoverModels ? {} : registerModels(first.settings.models, first.settings.protocol);
    const hasPrivateModelHeaders = Object.values(declaredModels).some(model => model.headers && Object.keys(model.headers).length > 0);
    if (enrichMetadata && !sharedCatalog) {
      const ttl = (options.catalogCacheHours ?? 24) * 3600000;
      sharedCatalog = track(requestHistory ? createCatalogCache(ttl, requestHistory, stop.signal) : loadModelCatalog.entry(ttl), true);
    }
    const catalog = enrichMetadata ? sharedCatalog : undefined;
    const lists = new Map<string, RefreshCache<ModelMap>>();
    if (discoverModels) for (const held of accounts) {
      const list = new RefreshCache((config.modelCacheHours ?? 24) * 3600000, signal =>
        fetchModels(held.account.config, held.primary.upstream, signal ? AbortSignal.any([stop.signal, signal]) : stop.signal),
      { store: requestHistory, identity: cacheIdentity("models", held.account), decode: decodeModels, stop: stop.signal });
      lists.set(held.account.keyId, track(list, true));
    }
    const availableModels = (models: ModelMap, account: ProviderAccount) => {
      let filtered: ModelMap | undefined;
      for (const [name, model] of Object.entries(models)) {
        if (model.keys === undefined) continue;
        const keys = Array.isArray(model.keys) ? model.keys : [model.keys];
        if (keys.includes(account.keyId)) continue;
        filtered ??= { ...models };
        delete filtered[name];
      }
      return filtered ?? models;
    };
    async function registeredModels(held: typeof first, signal?: AbortSignal, force = false, refreshCatalog = false) {
      if (!catalog) return declaredModels;
      const list = lists.get(held.account.keyId);
      const [discovered, metadata] = await Promise.all([
        list?.read(force, signal),
        catalog.read(refreshCatalog),
      ]);
      return enrichModels(discovered ? registerModels(discovered, held.settings.protocol) : declaredModels, config, metadata);
    }
    const history = new Map<string, Map<number, RequestHistoryBucket>>();
    let historyWarningShown = false;
    const recordHistory = async (keyId: string, ok: boolean, at = Date.now()) => {
      const bucketStart = Math.floor(at / (30 * 60 * 1000)) * (30 * 60 * 1000);
      if (requestHistory) { await requestHistory.record(id, keyId, ok, at); return; }
      const buckets = history.get(keyId) ?? new Map<number, RequestHistoryBucket>();
      const bucket = buckets.get(bucketStart) ?? { at: bucketStart, successCount: 0, failureCount: 0 };
      if (ok) bucket.successCount++; else bucket.failureCount++;
      buckets.set(bucketStart, bucket);
      const cutoff = at - 30 * 24 * 60 * 60 * 1000;
      for (const start of buckets.keys()) if (start < cutoff) buckets.delete(start);
      history.set(keyId, buckets);
    };
    const readHistory = async (keyId: string): Promise<RequestHistoryBucket[]> => {
      try { return requestHistory ? await requestHistory.read(id, keyId) : [...(history.get(keyId)?.values() ?? [])].sort((a, b) => a.at - b.at); }
      catch { if (!historyWarningShown) { historyWarningShown = true; console.warn("[advanced-provider] 请求历史读取失败"); } return []; }
    };
    const recordSafely = async (keyId: string, ok: boolean) => {
      try { await recordHistory(keyId, ok); }
      catch { if (!historyWarningShown) { historyWarningShown = true; console.warn("[advanced-provider] 请求历史写入失败"); } }
    };
    const checkinResults = scheduledCheckinResults;
    const overviewAccounts = accounts.flatMap(({ account }) => Array.isArray(account.config.key) ? poolMembers(account) : [account]);
    const balances = new Map<string, RefreshCache<ProviderUsage>>();
    for (const item of new Set([...overviewAccounts, ...accounts.map(held => held.account)])) {
      if (!descriptor.usage || !providerBalanceCredentials(item.config, id).length) continue;
      const balance = new RefreshCache((config.balanceCacheMinutes ?? 30) * 60_000, () =>
        usageLimit(() => {
          stop.signal.throwIfAborted();
          return providerUsage(item.config, stop.signal);
        }), { valid: result => !result.error, store: requestHistory, identity: cacheIdentity("balance", item),
          decode: decodeUsage, stop: stop.signal });
      balances.set(item.keyId, track(balance, false));
    }
    const overviewById = new Map(overviewAccounts.map(account => [account.keyId, account]));
    const historyId = (account: ProviderAccount) => {
      const pool = parseVirtualPoolKeyId(account.keyId);
      return pool ? `${pool.keyId}~${createHash("sha256").update(String(account.config.key)).digest("hex")}` : account.keyId;
    };
    const failureRedaction = (provider: string, text: string) => {
      const redact = (key: string) => key ? text.split(key).join("[REDACTED]") : text;
      return (upstreams.get(provider)?.redact(text) ?? text).replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]");
    };
    const failureAccount = (_provider: string, key?: string) => {
      if (!key) return "unknown";
      const token = key.replace(/^Bearer\s+/i, "");
      return overviewAccounts.find((item) => providerCredentials(item.config, item.config.id).includes(token))?.keyId ?? "unknown";
    };
    type Endpoint = typeof first.primary;
    const transportDependencies = async (held: Endpoint, forcedKey?: string) => {
      const settings = held.settings, scoped = new Map(upstreams);
      scoped.set(id, forcedKey ? createUpstreamFallback({ ...held.config, key: forcedKey, apiKey: undefined }, id) : held.upstream);
      return { projected: true, stateDir: settings.stateDir, summaryProviders, upstreams: scoped, upstreamWebSockets: webSockets, capabilityStores,
        ...(requestHistory ? { failureSink: requestHistory } : {}), failureAccountId: failureAccount,
        redact: failureRedaction };
    };
    const transportFor = (held: Endpoint, forcedKey?: string) => {
      if (!forcedKey) {
        if (!held.transport) {
          held.transport = transportDependencies(held).then((dependencies) => createSessionTransport(held.settings.transportOptions, dependencies));
          held.transport.catch(() => { held.transport = undefined; });
        }
        return held.transport;
      }
      const cacheKey = createHash("sha256").update(forcedKey).digest("hex");
      let pending = held.keyTransports.get(cacheKey);
      if (pending) {
        held.keyTransports.delete(cacheKey);
        held.keyTransports.set(cacheKey, pending);
        return pending;
      }
      const settings = held.settings;
      pending = transportDependencies(held, forcedKey).then((dependencies) => createSessionTransport(settings.transportOptions, dependencies));
      held.keyTransports.set(cacheKey, pending);
      pending.catch(() => { if (held.keyTransports.get(cacheKey) === pending) held.keyTransports.delete(cacheKey); });
      while (held.keyTransports.size > KEY_TRANSPORT_LIMIT) {
        const oldest = held.keyTransports.keys().next().value;
        if (oldest === undefined || oldest === cacheKey) break;
        const evicted = held.keyTransports.get(oldest)!;
        held.keyTransports.delete(oldest);
        void evicted.then((transport) => transport.close()).catch(() => {});
      }
      return pending;
    };
    async function forwardRequest(held: typeof first, keyId: string, request: Request, forcedKey?: string, onKey?: (key: string, outcome?: "completed" | "failed") => void) {
        const { account } = held;
        const url = new URL(request.url);
        const prefix = "/internal/providers/" + id + "/accounts/" + keyId + "/v1/";
        const suffix = url.pathname.slice(prefix.length);
        const outbound = inferenceProtocol(suffix);
        const endpoint = outbound ? held.endpoints.get(outbound) ?? held.primary : held.primary;
        const { settings } = endpoint;
        const target = new URL(settings.baseURL + "/");
        target.pathname += suffix;
        target.search = url.search;
        const headers = cleanHeaders(request.headers);
        const marker = headers.get(modelHeader);
        if (marker !== null) {
          const alias = decodeURIComponent(marker);
          for (const [name, value] of Object.entries(declaredModels[alias].headers!)) headers.set(name, value);
        } else if (hasPrivateModelHeaders && request.body) {
          // Some host SDK paths discard model headers. Inspect a copy only for
          // providers needing private headers; forward the original bytes.
          const mime = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
          let model: unknown;
          try {
            if (mime === "application/json") model = (await request.clone().json())?.model;
            else if (mime === "multipart/form-data") model = (await request.clone().formData()).get("model");
          } catch { return new Response(null, { status: 400 }); }
          if (typeof model === "string") {
            let selected: Headers | undefined;
            for (const [alias, declared] of Object.entries(availableModels(declaredModels, account))) {
              if (alias !== model && (declared.id ?? alias) !== model) continue;
              const candidate = new Headers(declared.headers);
              if (selected && !sameHeaders(selected, candidate)) {
                return Response.json({ error: { message: "无法确定模型请求头，请检查模型别名" } }, { status: 400 });
              }
              selected = candidate;
            }
            if (selected) for (const [name, value] of selected) headers.set(name, value);
          }
        }
        for (const [name, value] of Object.entries(settings.config.headers ?? {})) headers.set(name, value);
        if (request instanceof ProjectedRequest) applyHeaderOverrides(headers, request.overrides);
        for (const name of [modelHeader, "x-service-token", "x-service-registration"]) headers.delete(name);
        const authenticated = accountHeaders(headers, forcedKey ?? providerCredentials(account.config, id)[0], settings.protocol);
        const init = { method: request.method, headers: authenticated, body: request.body, signal: request.signal, duplex: "half" };
        return (await transportFor(endpoint, forcedKey)).fetch(id, new Request(target, init), undefined, (key, outcome) => onKey?.(key, outcome));
    }
    async function forwardIndependent(keyId: string, request: Request): Promise<Response> {
      const held = byKeyId.get(keyId)!;
      const marker = request.headers.get(modelHeader);
      if (marker !== null) {
        let alias: string;
        try { alias = decodeURIComponent(marker); } catch { return new Response(null, { status: 400 }); }
        if (!Object.hasOwn(declaredModels, alias) || !declaredModels[alias].headers) return new Response(null, { status: 400 });
        if (!Object.hasOwn(availableModels(declaredModels, held.account), alias)) return new Response(null, { status: 403 });
      }
      const suffix = new URL(request.url).pathname.split("/v1/")[1];
      const source = inferenceProtocol(suffix);
      if (!source || request.method !== "POST") return forwardTracked(keyId, request);
      const { account } = held;
      const protocol = selectProtocol(account.protocols, source);
      const { settings, upstream } = held.endpoints.get(protocol)!;
      if (source !== protocol) {
        // Reuse the public history and terminal stream machinery with exactly
        // one bound account. Its transport retains ownership of pool retries.
        held.translator ??= new TakeoverRouter({
          config: takeoverConfig, providers: [], stateDir: join(settings.stateDir, "gateway", id, keyId, settings.protocol,
            createHash("sha256").update(JSON.stringify([settings.baseURL, upstream.identityScope, providerCredentials(account.config, id)])).digest("hex")),
        });
        return held.translator.forward(request, {
          id, keyId, gateway, protocol: settings.protocol, models: availableModels(declaredModels, account),
          credentials: providerCredentials(account.config, id),
          forward: (outgoing) => {
            if (marker !== null) outgoing.headers.set(modelHeader, marker);
            return forwardTracked(keyId, outgoing);
          },
        });
      }
      let raw: string;
      try { raw = await readText(request.body); }
      catch { return jsonError(source, 413, "请求体过大或无法读取", "body_too_large"); }
      const trace = failureTrace.getStore();
      trace?.captureInput(raw);
      let body: JsonObject;
      try {
        body = JSON.parse(raw);
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      } catch { return jsonError(source, 400, "请求体必须是 JSON 对象", "invalid_json"); }
      let ir;
      try { ir = parseInferenceRequest(source, body, request.headers); }
      catch (error) {
        if (error instanceof TranslationError) return jsonError(source, 422, error.message, "unsupported_content");
        throw error;
      }
      const { request: transformed, overrides } = providerIR(ir, gateway,
        JSON.stringify([id, keyId, settings.baseURL, upstream.identityScope, providerCredentials(account.config, id)]));
      const headers = outboundHeaders(transformed, source, gateway.headers);
      if (!request.headers.has("accept")) headers.delete("accept");
      if (marker !== null) headers.set(modelHeader, marker);
      const projected = encodeInferenceRequest(transformed, source, ir.model, { policy: gateway.body, nativeSession: true });
      return forwardTracked(keyId, new ProjectedRequest(request.url, {
        method: "POST", headers, body: projected === body ? raw : JSON.stringify(projected), signal: request.signal,
      }, overrides));
    }

    async function forwardTracked(keyId: string, request: Request, forcedKey?: string) {
      const trace = failureTrace.getStore();
      const held = byKeyId.get(keyId)!;
      const account = held.account;
      const pool = Array.isArray(account.config.key);
      let selectedKey = forcedKey, recorded = false, terminalOutcome: "completed" | "failed" | undefined;
      const record = async (ok: boolean) => {
        if (recorded) return;
        recorded = true;
        const member = pool ? poolMembers(account).find(item => item.config.key === selectedKey) : account;
        if (member) trace?.select(id, member.keyId, ok && terminalOutcome !== "failed");
        if (member) await recordSafely(historyId(member), ok && terminalOutcome !== "failed");
      };
      try {
        const response = await forwardRequest(held, keyId, request, forcedKey, (key, outcome) => {
          if (key) selectedKey = key;
          if (outcome === "failed") terminalOutcome = "failed";
        });
        if (!response.body) {
          await record(response.ok && terminalOutcome !== "failed");
          return response;
        }
        // A compaction notice can send headers before the final inference has
        // selected its key. Attribute the request when the body terminates.
        const reader = response.body.getReader();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) { await record(response.ok && terminalOutcome !== "failed"); controller.close(); }
              else controller.enqueue(chunk.value);
            } catch (error) { await record(false); controller.error(error); }
          },
          async cancel(reason) {
            try { await reader.cancel(reason); } finally { await record(false); }
          },
        });
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } catch (error) {
        await record(false);
        throw error;
      }
    }
    return {
      descriptor,
      async registration(signal: AbortSignal) {
        return { models: publicModels(await registeredModels(first, signal)) };
      },
      async models(keyId: string, signal: AbortSignal) {
        const held = byKeyId.get(keyId)!;
        return publicModels(availableModels(await registeredModels(held, signal), held.account));
      },
      hasAccount: keyId => overviewById.has(keyId) || byKeyId.has(keyId),
      async usage(keyId: string, force = false) {
        const balance = balances.get(keyId);
        if (!balance) return { windows: [] };
        return balance.read(force);
      },
      async checkin(keyId: string, provider?: unknown): Promise<CheckinResult> {
        const account = overviewById.get(keyId) ?? byKeyId.get(keyId)!.account;
        if (!account.config.checkin) return { outcome: "inactive", message: "此账号未启用签到" };
        if (!hasCheckinCredential(account.config)) return { outcome: "ineligible", message: "此账号未配置签到凭据" };
        const result = await checkinFor(account)(undefined, provider);
        checkinResults.set(keyId, result);
        const baseURL = checkinBaseURLs.get(id + "\0" + keyId) ?? providerBaseURLs(account.config)[0];
        const expression = config.checkinCron ?? checkinCron.defaultExpression;
        const scheduled = !Array.isArray(account.config.key) || hasCheckinCredential(account.config);
        await writeCheckinStatus(currentCheckinAccount(account), baseURL, result, scheduled ? nextCheckinAt(expression) : undefined).catch(() => {
          console.warn("[advanced-provider] 签到状态保存失败", id, keyId);
        });
        return result;
      },
      async overview() {
        return Promise.all(overviewAccounts.map(async item => {
          let result = checkinResults.get(item.keyId);
          if (result === undefined && item.config.checkin && hasCheckinCredential(item.config)) {
            const baseURL = checkinBaseURLs.get(id + "\0" + item.keyId) ?? providerBaseURLs(item.config)[0];
            try {
              result = parseCheckinStatus(JSON.parse(await readFile(checkinCheckpointFile(currentCheckinAccount(item), baseURL), "utf8")));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[advanced-provider] 签到状态读取失败", id, item.keyId);
            }
          }
          return {
            keyId: item.keyId, accountName: item.config.name ?? item.keyId,
            history: await readHistory(historyId(item)),
            checkin: { enabled: !!item.config.checkin, eligible: !!item.config.checkin && hasCheckinCredential(item.config), ...(result === undefined ? {} : { result }) },
            usage: await balances.get(item.keyId)?.snapshot() ?? { windows: [] },
            balanceEnabled: balances.has(item.keyId),
          };
        }));
      },
      async rawModels(keyId: string, signal?: AbortSignal, force = false, refreshCatalog = false) {
        const held = byKeyId.get(keyId)!;
        try {
          return availableModels(await registeredModels(held, signal, force, refreshCatalog), held.account);
        } catch (error) {
          // A failed discovery must not remove a working takeover route.
          if (signal?.aborted || !await lists.get(keyId)?.snapshot()) throw error;
          return availableModels(await registeredModels(held, signal), held.account);
        }
      },
      async previewModels(signal, force = false, refreshCatalog = false) {
        const models = new Map<string, ModelConfig>();
        const discovered = await Promise.all(accounts.map((held) => modelLimit(async () =>
          availableModels(await registeredModels(held, signal, force, refreshCatalog), held.account))));
        for (const accountModels of discovered) {
          for (const [name, model] of Object.entries(accountModels)) if (!models.has(name)) models.set(name, model);
        }
        return Object.fromEntries(models) as ModelMap;
      },
      forward: forwardIndependent,
      forwardWithKey: (keyId, key, request) => forwardTracked(keyId, request, key),
    };
  }

  let scheduler: CheckinScheduler | undefined;
  let retirement: Promise<void> | undefined;
  let active = 0;
  const drained = Promise.withResolvers<void>();
  function release() {
    if (--active === 0 && retirement) drained.resolve();
  }
  async function run<T>(id: string, call: (provider: RuntimeProvider) => Promise<T>): Promise<T> {
    if (retirement) throw new Error("运行时已停用");
    active++;
    let streaming = false;
    try {
      const result = await call(providers.get(id)!);
      if (!(result instanceof Response)) return result;
      const trace = failureTrace.getStore();
      if (!result.body) {
        await trace?.finish(result);
        return result;
      }
      const reader = result.body.getReader();
      let released = false;
      const done = async (completed = true, cancelled = false) => {
        if (released) return;
        released = true;
        await trace?.finish(result, completed, cancelled);
        release();
      };
      const body = new ReadableStream({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) { await done(); controller.close(); }
            else { trace?.append(chunk.value); controller.enqueue(chunk.value); }
          } catch (error) { await done(false); controller.error(error); }
        },
        async cancel(reason) { try { await reader.cancel(reason); } finally { await done(false, true); } },
      });
      streaming = true;
      return new Response(body, result) as T;
    } finally { if (!streaming) release(); }
  }
  const providerShape = prepared.map((entry) => {
    if (!entry) return null;
    const { config, id, accounts } = entry;
    const source = config.key ?? config.apiKey;
    const identities = Array.isArray(source) ? source : [source];
    return {
      id, name: config.name ?? id, npm: accounts[0].settings.npm,
      protocol: accounts[0].settings.protocol,
      searches: config.enableSearch === true,
      models: config.models === undefined ? undefined : publicModels(registerModels(accounts[0].settings.models, accounts[0].settings.protocol)),
      manualModels: config.models !== undefined && !Array.isArray(config.models),
      accounts: accounts.map(({ account }, index) => {
        const identity = identities[index];
        return { keyId: account.keyId, authKey: account.authKey, name: account.config.name, protocol: account.protocols[0],
          implicitIdentity: typeof identity === "object" && identity?.id !== undefined ? undefined : account.config.key };
      }),
    };
  });
  let registrationShape: string;
  if (takeoverRouter) {
    const entries = prepared.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const order = effectiveRouteOrder(takeoverConfig, entries.map((entry) => entry.id));
    const automatic = entries.some((entry) => entry.config.models === undefined);
    if (automatic) {
      registrationShape = JSON.stringify({ takeover: true, perProvider: takeoverConfig.perProvider, provider: takeoverConfig.provider, order, metadata: Object.fromEntries(takeoverConfig.metadata), providers: providerShape });
    } else {
      const routes = new Map<string, { provider: { id: string }; sourceAlias: string; model: ModelConfig; protocol: Protocol }[]>();
      for (const id of order) {
        const entry = entries.find((item) => item.id === id)!;
        for (const [sourceAlias, model] of Object.entries(entry.accounts[0].settings.models)) {
          const first = entry.accounts.find(({ account }) => model.keys === undefined || (Array.isArray(model.keys) ? model.keys : [model.keys]).includes(account.keyId));
          if (!first) continue;
          const alias = publicModelId(takeoverConfig, id, sourceAlias);
          const source = { provider: entry, sourceAlias, model, protocol: first.settings.protocol };
          const group = routes.get(alias);
          if (group) group.push(source);
          else routes.set(alias, [source]);
        }
      }
      applyTakeoverMappings(takeoverConfig, routes);
      const publicCatalog: Record<string, ModelConfig> = Object.create(null);
      for (const [alias, [first]] of routes) {
        const override = takeoverConfig.metadata.get(alias);
        publicCatalog[alias] = publicTakeoverModel(alias, override, first.model, override?.protocol ?? first.protocol);
      }
      registrationShape = JSON.stringify({ takeover: true, provider: takeoverConfig.provider, catalog: publicCatalog });
    }
  } else registrationShape = JSON.stringify(providerShape);
  return {
    registrationShape,
    slots,
    activate() {
      if (retirement || activated) return;
      activated = true;
      void requestHistory?.prune().catch(() => {});
      if (!jobs.length) return;
      scheduler = new CheckinScheduler(jobs);
      scheduler.start();
    },
    retire() {
      scheduler?.stop();
      for (const cancel of unsubscribe) cancel();
      stop.abort();
      return retirement ??= (async () => {
        if (active) await drained.promise;
        try { await scheduler?.close(); } catch {}
        for (const entry of prepared) if (entry) for (const held of entry.accounts) {
          await held.translator?.retire();
          for (const endpoint of held.endpoints.values()) {
            const pending = [...endpoint.keyTransports.values()];
            if (endpoint.transport) pending.push(endpoint.transport);
            endpoint.transport = undefined;
            endpoint.keyTransports.clear();
            for (const transport of pending) {
              try { await (await transport).close(); } catch { /* 失败的惰性传输无需关闭 */ }
            }
          }
        }
        for (const webSocket of [...webSockets.values()]) {
          try { await webSocket.close(); } catch {}
        }
        webSockets.clear();
        try { await takeoverRouter?.retire(); } catch {}
        await Promise.all(caches.map(cache => cache.settle()));
        try { await requestHistory?.close(); } catch {}
      })();
    },
    registration: (id, signal) => run(id, p => p.registration(signal)),
    models: (id, keyId, signal) => run(id, p => p.models(keyId, signal)),
    previewModels: (id, signal, force = false, refreshCatalog = false) => run(id, async p =>
      publicModels(await p.previewModels(signal, force, refreshCatalog))),
    hasAccount: (id, keyId) => providers.get(id)?.hasAccount(keyId) ?? false,
    usage: (id, keyId, force) => run(id, p => p.usage(keyId, force)),
    checkin: (id, keyId, provider) => run(id, p => p.checkin(keyId, provider)),
    overview: async () => (await Promise.all([...providers.entries()].filter(([id]) => id !== takeoverRouter?.descriptor.id).map(async ([providerId, runtime]) =>
      (await runtime.overview()).map((account) => ({ providerId, providerName: runtime.descriptor.name, ...account }))))).flat(),
    failures: async () => requestHistory ? requestHistory.readFailures() : [],
    requests: async () => requestHistory ? requestHistory.readRequests() : [],
    capabilities: async (id) => capabilityStores.get(id)?.list() ?? [],
    removeCapability: async (id, capabilityId) => { await capabilityStores.get(id)?.remove(capabilityId); },
    forward: (id, keyId, request) => {
      const forward = () => run(id, p => p.forward(keyId, request));
      return requestHistory
        ? failureTrace.run(new FailureTrace(requestHistory, id, keyId, request, failureSecrets), forward)
        : forward();
    },
    ...(takeoverRouter ? { takeoverCatalog: () => takeoverRouter!.catalogSummary() } : {}),
  };
}

// Magpie sends images through the OpenAI-compatible SDK even when the
// provider's text models use Responses. Only infer IDs for Images API families.
function registerModels(models: ModelMap, protocol: Protocol): ModelMap {
  if (protocol === "anthropic") return models;
  return Object.fromEntries(Object.entries(models).map(([id, model]) => {
    const output = model.modalities?.output;
    const image = output ? output.includes("image") && !output.includes("text")
      : /(?:^|\/)(?:gpt-image|chatgpt-image|dall-e|imagen|qwen-image|z-image|seedream|flux|stable-diffusion|sdxl|cogview|sensenova-u1)(?:[-.\d:]|$)/i.test(model.id ?? id);
    if (!image) return [id, model];
    return [id, { ...model, 
      modalities: { ...model.modalities, output: output ?? ["image"] } }];
  }));
}

function collectModels(models: Map<string, ModelConfig>, body: JsonObject) {
  for (const m of Array.isArray(body.data) ? body.data : []) {
    if (typeof m?.id !== "string" || !m.id.trim()) continue;
    const output = m.modalities?.output ?? m.output_modalities ?? m.architecture?.output_modalities;
    const kinds = Array.isArray(output) && output.length && output.every((v) => typeof v === "string" && v.trim())
      ? output : m.kind === "image" || m.type === "image" ? ["image"] : undefined;
    models.set(m.id, kinds ? { modalities: { output: kinds } } : {});
  }
}

async function fetchModels(config: ProviderAccount["config"], upstream: UpstreamFallback, signal?: AbortSignal) {
  const client = createCodexFetch(config);
  try {
    return await discoverModels(config, upstream, client.fetch, signal);
  } finally {
    await client.close();
  }
}

async function discoverModels(config: ProviderAccount["config"], upstream: UpstreamFallback, send: ReturnType<typeof createCodexFetch>["fetch"], signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(12_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = new Headers(config.headers ?? {});
  const bases = providerBaseURLs(config);
  const options = {
    redirect: "error" as const, signal: deadline,
    ...(config.http1Only === true ? { protocol: "http1.1" as const } : {}),
    ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
  };
  const models = new Map<string, ModelConfig>();
  let primary: string | undefined;
  const primaryLookup = async () => {
    let response: Response;
    try {
      response = await upstream.fetch(new URL("models", bases[0]), { ...options, headers },
        async (url, init) => send(url, init), undefined, key => { primary = key; });
    } catch (error) {
      return new DiscoveryError(`${config.id}: 获取 /models 失败（${failureCode(error)}），请检查上游连接或手动配置 models`);
    }
    let body: JsonObject | undefined;
    let detail: string | undefined;
    if (response.ok) {
      try { body = await response.json(); }
      catch { return new DiscoveryError(`${config.id}: /models 未返回有效 JSON，请手动配置 models`); }
      if (body) collectModels(models, body);
      if (models.size) return;
      detail = bodyError(body);
    } else {
      const text = (await readText(response.body, 16 * 1024).catch(() => "")).trim();
      try { detail = bodyError(JSON.parse(text)); }
      catch { if (!/^[<{\[]/.test(text)) detail = text; }
    }
    const message = response.ok ? `${config.id}: /models 未返回可用模型，请手动配置 models` : `${config.id}: 获取 /models 失败（HTTP ${response.status}）`;
    if (detail) {
      detail = upstream.redact(detail).replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]");
      for (const value of headers.values()) if (value) detail = detail.replaceAll(value, "[REDACTED]");
      detail = detail.trim().slice(0, 512);
    }
    return new DiscoveryError(message, detail);
  };
  const failure = await primaryLookup();
  if (Array.isArray(config.key) && config.key.length > 1) {
    const keys = providerCredentials(config, config.id);
    const protocol = protocolOf(config);
    const limit = createLimiter(8);
    const results = await Promise.all(keys.filter(key => !models.size || key !== primary).map(key => limit(async () => {
      for (const base of bases) {
        if (deadline.aborted) break;
        try {
          const response = await send(new URL("models", base), { ...options, headers: accountHeaders(headers, key, protocol) });
          if (response.ok) return await response.json();
          void response.body?.cancel().catch(() => {});
        } catch { /* Try the next address for this key. */ }
      }
    })));
    // Merge in configuration order, independent of network completion order.
    for (const body of results) if (body) collectModels(models, body);
  }
  if (!models.size && failure) throw failure;
  return modelMap(Object.fromEntries(models));
}
