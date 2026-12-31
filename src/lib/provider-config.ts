import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { balancePresets, defaultBalance } from "./balance/registry.ts";
import { presets } from "./checkin/registry.ts";
import type { Policy, RequestLimit, StatefulPolicy } from "./core.ts";
import { PROTOCOLS, protocolPriority } from "./protocols.ts";
import type { JsonObject, Protocol } from "./types.ts";
import { validateProxy, type ProxyConfig } from "./provider-proxy.ts";

export { PROTOCOLS };

export type CustomScript = { type: "module" | "upload" | "code"; source: string };
export type BalanceConfig = boolean | string | { type: "preset"; preset: string } | CustomScript;

export type CheckinConfig = { timeoutMs?: number; refreshToken?: string; headers?: Record<string, string> } & (
  | { type: "preset"; preset: string; targetBalance?: number }
  | CustomScript
);

interface CredentialBinding {
  key: string;
  cred?: string;
  balance_key?: string;
}

interface BalanceCredential {
  key: string;
  user_id?: string;
}

type AccountKey = string | ({ protocols?: string[]; protocol?: string | string[]; id?: string; name?: string; cred?: string; telegramAccount?: string; balance_key?: string } &
  (CredentialBinding | { keys: (string | CredentialBinding)[] }));

interface NormalizedKey {
  id?: string;
  name?: string;
  balance_key?: string;
  keys: string[];
  bindings: CredentialBinding[];
}

export interface RetryConfig extends JsonObject {
  sameKeyRetries?: number;
  maxRetries?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  pool?: {
    sameKeyRetries?: number;
    switchKeyRetries?: number;
  };
}

export const RETRY_LIMITS = { count: 20, delayMs: 600000, initialDelayMs: 500, maxDelayMs: 30000 };

export interface ModelConfig extends JsonObject {
  id?: string;
  name?: string;
  keys?: string | string[];
  provider?: { npm?: string };
  modalities?: { input?: string[]; output?: string[] };
  cost?: { input?: number; output?: number; cache?: { read?: number; write?: number } };
  limit?: { context?: number; output?: number };
  temperature?: boolean;
  reasoning?: boolean;
  attachment?: boolean;
  tool_call?: boolean;
  headers?: Record<string, string>;
  options?: JsonObject;
  variants?: Record<string, JsonObject>;
}

export type ModelMap = Record<string, ModelConfig & { name: string; tool_call: boolean }>;

// Providers, templates and global defaults can each supply only part of the configuration.
export interface ProviderConfig extends JsonObject {
  proxy?: ProxyConfig;
  gateway?: Partial<Record<"headers" | "body", { mode?: "whitelist" | "blacklist" | "permissive"; fields?: string[] }>>;
  id?: string;
  enabled?: boolean;
  name?: string;
  templates?: string[];
  protocol?: string;
  baseURL?: string | string[];
  headers?: Record<string, string>;
  key?: AccountKey | AccountKey[];
  apiKey?: AccountKey | AccountKey[];
  keyId?: string;
  cred?: string;
  telegramAccount?: string;
  credentialBindings?: CredentialBinding[];
  accountBalanceKey?: string;
  balance?: BalanceConfig;
  balanceUseWafer?: boolean;
  checkin?: false | CheckinConfig;
  checkinCron?: string;
  models?: string[] | Record<string, ModelConfig>;
  stateDir?: string;
  summary?: Policy["summary"];
  responses?: Policy["responses"];
  diagnostics?: boolean;
  useCodexHeaders?: boolean;
  useCodexTls?: boolean;
  stripSubagent?: boolean;
  http1Only?: boolean;
  rejectUnauthorized?: boolean;
  modelCacheHours?: number;
  balanceCacheMinutes?: number;
  enableWebSocket?: boolean;
  enableSearch?: boolean;
  enableImageReadTool?: boolean;
  enablePack?: boolean;
  compactionTimeoutMs?: number;
  compactionMode?: Policy["compactionMode"];
  messageLimitFormat?: Policy["messageLimitFormat"];
  sessionRotationFormat?: Policy["sessionRotationFormat"];
  sessionRotationNotice?: boolean;
  maxMessages?: number;
  maxRequests?: RequestLimit;
  timeoutMs?: number;
  retry?: RetryConfig;
  maxRetainedRatio?: number;
  postCompactionInput?: boolean | string;
  postCompactionEvents?: Policy["postCompactionEvents"];
  compactionTargetRatio?: number;
  compactionNotice?: boolean;
  contextWindowPrompt?: boolean | string;
}

export interface SummaryTarget {
  proxy?: ProxyConfig;
  id: string;
  url: string;
  protocol: Protocol;
  model: string;
  key: string;
  useCodexHeaders?: boolean;
  useCodexTls?: boolean;
  stripSubagent?: boolean;
  http1Only?: boolean;
  rejectUnauthorized?: boolean;
  headers: Record<string, string>;
  timeoutMs?: number;
}

export interface ProviderAccount {
  protocols: Protocol[];
  authKey: string;
  keyId: string;
  config: ProviderConfig & { id: string; key: string | string[]; keyId: string; credentialBindings: CredentialBinding[] };
}

export function protocolOf(config: { protocol?: string }): Protocol {
  const protocol = config.protocol ?? "responses";
  if (!Object.hasOwn(PROTOCOLS, protocol)) throw new Error("protocol 必须是 responses、chat 或 anthropic");
  return protocol as Protocol;
}

export function accountHeaders(source: HeadersInit | undefined, key: string, protocol: Protocol) {
  const headers = new Headers(source);
  headers.delete("authorization"); headers.delete("x-api-key"); headers.delete("api-key");
  if (protocol === "anthropic") {
    headers.set("x-api-key", key);
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  } else headers.set("authorization", `Bearer ${key}`);
  return headers;
}

export function apiBase(value: string | URL) {
  let base;
  try { base = new URL(value); } catch { throw new Error("Base URL 必须是完整的 HTTP(S) API 根地址"); }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error("Base URL 不能含凭据、查询参数或片段");
  if (/\/(responses|chat\/completions|messages)\/?$/.test(base.pathname)) throw new Error("请填写 API 根地址（例如 /v1），不要包含 /responses、/chat/completions 或 /messages");
  base.pathname = base.pathname.replace(/\/+$/, "") + "/";
  if (base.href === "https://anyrouter.top/") base.pathname = "/v1/";
  return base;
}

export function modelMap(value: unknown): ModelMap {
  const entries = Array.isArray(value) ? value.map((id) => [id, { name: id }]) : Object.entries(value ?? {});
  if (!entries.length || entries.some(([id, model]) => typeof id !== "string" || !id.trim() || !model || typeof model !== "object" || Array.isArray(model))) throw new Error("请至少填写一个模型 ID，或从上游获取模型");
  return Object.fromEntries(entries.map(([id, model]) => [id, { name: id, tool_call: true, ...model }]));
}

export function retrySettings(config: Pick<ProviderConfig, "retry">, pool: boolean) {
  const retry = config.retry;
  return {
    retries: (pool ? retry?.pool?.sameKeyRetries : retry?.maxRetries) ?? retry?.sameKeyRetries ?? 0,
    switchKeyRetries: pool ? retry?.pool?.switchKeyRetries : undefined,
    initialDelayMs: retry?.initialDelayMs ?? RETRY_LIMITS.initialDelayMs,
    maxDelayMs: retry?.maxDelayMs ?? RETRY_LIMITS.maxDelayMs,
  };
}

export function validateRetry(retry: unknown, path = "retry"): asserts retry is RetryConfig | undefined {
  if (retry === undefined) return;
  if (!retry || typeof retry !== "object" || Array.isArray(retry)) throw new Error(`${path} 必须是对象`);
  const value = retry as Record<string, unknown>;
  const checkCount = (field: string, entry: unknown) => {
    if (entry !== undefined && (!Number.isSafeInteger(entry) || (entry as number) < 0 || (entry as number) > RETRY_LIMITS.count))
      throw new Error(`${path}.${field} 必须是 0–${RETRY_LIMITS.count} 的整数`);
  };
  const checkDelay = (field: string, entry: unknown) => {
    if (entry !== undefined && (!Number.isSafeInteger(entry) || (entry as number) < 0 || (entry as number) > RETRY_LIMITS.delayMs))
      throw new Error(`${path}.${field} 必须是 0–${RETRY_LIMITS.delayMs} 的整数`);
  };
  checkCount("sameKeyRetries", value.sameKeyRetries);
  checkCount("maxRetries", value.maxRetries);
  checkDelay("initialDelayMs", value.initialDelayMs);
  checkDelay("maxDelayMs", value.maxDelayMs);
  if (value.pool !== undefined) {
    if (!value.pool || typeof value.pool !== "object" || Array.isArray(value.pool)) throw new Error(`${path}.pool 必须是对象`);
    const pool = value.pool as Record<string, unknown>;
    checkCount("pool.sameKeyRetries", pool.sameKeyRetries);
    checkCount("pool.switchKeyRetries", pool.switchKeyRetries);
  }
}

export function validateSummary(summary?: JsonObject): asserts summary is Policy["summary"] {
  if (summary === undefined) return;
  if (!summary || typeof summary !== "object" || Array.isArray(summary)) throw new Error("summary 必须是对象");
  if (Object.hasOwn(summary, "url") || Object.hasOwn(summary, "apiKeyEnv")) throw new Error("summary.url / summary.apiKeyEnv 已移除，请用 summary.provider 引用 providers 中的供应商 ID");
  if (summary.provider !== undefined && (typeof summary.provider !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(summary.provider))) throw new Error("summary.provider 必须是有效的供应商 ID");
  if (summary.enabled !== undefined && typeof summary.enabled !== "boolean") throw new Error("summary.enabled 必须是布尔值");
  if (summary.useCurrentModel !== undefined && typeof summary.useCurrentModel !== "boolean") throw new Error("summary.useCurrentModel 必须是布尔值");
  for (const field of ["model", "prompt"]) if (summary[field] !== undefined && (typeof summary[field] !== "string" || !summary[field].trim())) throw new Error(`summary.${field} 必须是非空字符串`);
  for (const [field, min] of [["timeoutMs", 100], ["maxTokens", 1], ["maxInputChars", 1]] as const)
    if (summary[field] !== undefined && (!Number.isSafeInteger(summary[field]) || (summary[field] !== 0 && summary[field] < min))) throw new Error(`summary.${field} 必须是 0（不限）或至少 ${min} 的整数`);
}

function stringList(value: unknown, field: string): string[] {
  const values = Array.isArray(value) ? value : [value];
  if (!values.length || values.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error(`${field} 必须是非空字符串或非空字符串数组`);
  return [...new Set(values.map((entry) => entry.trim()))];
}

export function providerBaseURLs(config: ProviderConfig) {
  return [...new Set(stringList(config.baseURL, "baseURL").map((value) => apiBase(value).href))];
}

function balanceCredential(value: unknown, field: string): BalanceCredential {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} 必须是非空字符串；用户 ID 请与 key 一起编码为 JSON 字符串`);
  const token = value.trim();
  if (!token.startsWith("{")) return { key: token };
  let entry;
  try { entry = JSON.parse(token); } catch { throw new Error(`${field} 必须是有效的 JSON 对象字符串`); }
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.key !== "string" || !entry.key.trim()) throw new Error(`${field} JSON 字符串必须包含非空 key`);
  const credential: BalanceCredential = { key: entry.key.trim() };
  if (Object.hasOwn(entry, "user_id")) {
    const userId = typeof entry.user_id === "number" ? entry.user_id
      : typeof entry.user_id === "string" && /^\d+$/.test(entry.user_id.trim()) ? Number(entry.user_id) : NaN;
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error(`${field} JSON 字符串中的 user_id 必须是正安全整数或对应的数字字符串`);
    credential.user_id = String(userId);
  }
  return credential;
}

function accountBalanceKey(value: unknown, field: string) {
  if (typeof value === "string" && !value.trim()) return;
  balanceCredential(value, field);
  return value as string;
}

function rejectProviderBalanceKey(config: JsonObject, id: string) {
  if (Object.hasOwn(config, "balance_key")) throw new Error(`${id}.balance_key 已移除，请迁移到 API key 账号对象（与 key / cred 同级）或账号池对象的 balance_key 字符串`);
}

function uniqueBalanceCredentials(credentials: BalanceCredential[]) {
  const seen = new Map<string, Set<string | undefined>>();
  return credentials.filter(({ key, user_id }) => {
    let users = seen.get(key);
    if (!users) seen.set(key, users = new Set());
    if (users.has(user_id)) return false;
    users.add(user_id);
    return true;
  });
}

function accountKey(value: string | JsonObject, field: string): NormalizedKey {
  const credentialBinding = (entry: string | JsonObject, path: string): CredentialBinding => {
    if (typeof entry === "string" && entry.trim()) return { key: entry.trim() };
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof entry.key !== "string" || !entry.key.trim()) throw new Error(`${path} 必须是密钥字符串或包含 key 的对象`);
    if (entry.cred !== undefined && typeof entry.cred !== "string") throw new Error(`${path}.cred 必须是字符串`);
    return { key: entry.key.trim(), ...(entry.cred === undefined ? {} : { cred: entry.cred }), ...(entry.balance_key === undefined ? {} : { balance_key: accountBalanceKey(entry.balance_key, `${path}.balance_key`) }) };
  };
  if (typeof value === "string") {
    const keys = stringList(value, field);
    return { keys, bindings: keys.map((key) => ({ key })) };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} 必须是密钥字符串、密钥对象或密钥池对象`);
  if (value.telegramAccount !== undefined && (typeof value.telegramAccount !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(value.telegramAccount))) throw new Error(`${field}.telegramAccount 必须是有效的 Telegram 账号 ID`);
  if (Object.hasOwn(value, "keys")) {
    if (!Array.isArray(value.keys) || !value.keys.length) throw new Error(`${field}.keys 必须是非空数组`);
    for (const prop of ["id", "name"]) if (value[prop] !== undefined && (typeof value[prop] !== "string" || !value[prop].trim())) throw new Error(`${field}.${prop} 必须是非空字符串`);
    const bindings = value.keys.map((entry, index) => {
      const path = `${field}.keys[${index}]`;
      if (entry?.protocols !== undefined || entry?.protocol !== undefined) throw new Error(`${path} 的协议请配置在账号池外层`);
      return credentialBinding(entry, path);
    });
    if (value.id !== undefined && !/^[a-z0-9][a-z0-9_-]*$/.test(value.id)) throw new Error(`${field}.id 必须是有效的 key ID`);
    return { keys: [...new Set(bindings.map(({ key }) => key))], bindings, id: value.id, name: value.name,
      ...(value.balance_key === undefined ? {} : { balance_key: accountBalanceKey(value.balance_key, `${field}.balance_key`) }) };
  }
  const binding = credentialBinding(value, field);
  for (const prop of ["id", "name"]) if (value[prop] !== undefined && (typeof value[prop] !== "string" || !value[prop].trim())) throw new Error(`${field}.${prop} 必须是非空字符串`);
  if (value.id !== undefined && !/^[a-z0-9][a-z0-9_-]*$/.test(value.id)) throw new Error(`${field}.id 必须是有效的 key ID`);
  return { keys: [binding.key], bindings: [binding], id: value.id, name: value.name, balance_key: binding.balance_key };
}

function accountProtocols(entry: JsonObject | string, fallback: Protocol, path: string): Protocol[] {
  if (typeof entry === "string") return [fallback];
  if (entry.protocols !== undefined && entry.protocol !== undefined) throw new Error(`${path} 不能同时配置 protocol 和 protocols`);
  const value = entry.protocols !== undefined ? entry.protocols : typeof entry.protocol === "string" ? [entry.protocol] : entry.protocol;
  if (value === undefined) return [fallback];
  if (!Array.isArray(value) || !value.length || value.some((p) => !protocolPriority.includes(p))) {
    throw new Error(`${path}.protocols 必须是 responses、anthropic、chat 组成的非空数组`);
  }
  return protocolPriority.filter((protocol) => value.includes(protocol));
}

export function providerAccounts(config: JsonObject, id: string): ProviderAccount[] {
  rejectProviderBalanceKey(config, id);
  const source = config.key ?? config.apiKey;
  if (config.key !== undefined && config.apiKey !== undefined && JSON.stringify(config.key) !== JSON.stringify(config.apiKey)) throw new Error(`${id}: key 与 apiKey 不一致`);
  const entries = Array.isArray(source) ? source : source === undefined ? [] : [source];
  if (!entries.length) throw new Error(`${id}: 请在 providers 中配置 key 或 apiKey；登录入口已移除`);
  const fallback = protocolOf(config);
  return entries.map((entry, index) => {
    const path = `${id}.${Array.isArray(source) ? `key[${index}]` : "key"}`;
    const normalized = accountKey(entry, path);
    const protocols = accountProtocols(entry, fallback, path);
    const isPool = entry && typeof entry === "object" && Object.hasOwn(entry, "keys");
    const keyId = normalized.id ?? `key-${index + 1}`;
    // Magpie keeps the first account under the provider id and later ones under
    // id#<slot>; the slot is our stable key/pool id, so a config reload finds
    // the same account instead of creating another.
    const authKey = index === 0 ? id : `${id}#${keyId}`;
    return { authKey, keyId, protocols, config: { ...config, id, protocol: protocols[0], name: normalized.name ?? (entries.length === 1 ? config.name : `${config.name ?? id} (${entry?.name ?? keyId})`),
      key: isPool ? normalized.keys : normalized.keys[0], keyId, credentialBindings: normalized.bindings,
      telegramAccount: entry?.telegramAccount,
      cred: entry?.cred ?? (typeof entry === "string" ? config.cred : undefined), accountBalanceKey: normalized.balance_key, apiKey: undefined } };
  });
}

export function providerCredentials(config: JsonObject, id: string): string[] {
  const key = config.key;
  if (typeof key === "string") return stringList(key, `${id}.key`);
  if (Array.isArray(key) && key.every((value) => typeof value === "string")) return [...new Set(key.flatMap((value) => stringList(value, `${id}.key`)))];
  return [...new Set(providerAccounts(config, id).flatMap(({ config: account }) => providerCredentials(account, account.id)))];
}

export function providerCredential(config: JsonObject, id: string) {
  return providerCredentials(config, id)[0];
}

export function providerBalanceCredentials(config: JsonObject, id: string, { explicitOnly = false } = {}) {
  rejectProviderBalanceKey(config, id);
  const accounts: ProviderConfig[] = config.credentialBindings === undefined ? providerAccounts(config, id).map(({ config: account }) => account) : [config];
  const fallbackToApiKey = !explicitOnly && balancePresets.get(balanceStyle(config))?.metadata.fallbackToApiKey;
  return uniqueBalanceCredentials(accounts.flatMap((account) => {
    if (account.accountBalanceKey !== undefined) return [balanceCredential(account.accountBalanceKey, `${account.id ?? id}.key.balance_key`)];
    return account.credentialBindings!.flatMap(({ key, balance_key }, index) => {
      if (balance_key !== undefined) return [balanceCredential(balance_key, `${account.id ?? id}.key.keys[${index}].balance_key`)];
      return fallbackToApiKey ? [{ key }] : [];
    });
  }));
}

export function resolveSummaryProvider(summary: JsonObject | undefined, currentId: string, providers: Record<string, ProviderConfig> = {},
  mode?: Policy["compactionMode"], rotation?: Policy["sessionRotationFormat"]): SummaryTarget | null {
  if (mode && !mode.includes("model") && (!rotation || rotation === "off")) return null;
  validateSummary(summary);
  const id = summary?.provider;
  if (summary?.useCurrentModel) return null;
  if (id === undefined || id === currentId) {
    if (summary?.useCurrentModel === false && !summary.model) throw new Error("选择其他压缩模型时请填写 summary.model");
    return null;
  }
  const config = Object.hasOwn(providers, id) ? providers[id] : null;
  if (!config || typeof config !== "object" || Array.isArray(config) || config.enabled === false) throw new Error(`summary.provider ${id} 不存在或已禁用`);
  const settings = providerSettings(config, id), key = providerCredential(config, id);
  const selected = summary!.model ?? Object.keys(settings.models)[0];
  const selectedModel = settings.models[selected] ?? Object.values(settings.models).find((entry) => entry.id === selected);
  const model = selectedModel?.id ?? selected;
  if (typeof model !== "string" || !model.trim()) throw new Error(`summary.provider ${id} 未配置模型列表，请显式填写 summary.model`);
  return { id, url: new URL(PROTOCOLS[settings.protocol].path, providerBaseURLs(config)[0]).href,
    protocol: settings.protocol, model, key, useCodexHeaders: config.useCodexHeaders, stripSubagent: config.stripSubagent,
    useCodexTls: config.useCodexTls, http1Only: config.http1Only, rejectUnauthorized: config.rejectUnauthorized, proxy: config.proxy,
    headers: { ...(selectedModel?.headers ?? {}), ...(config.headers ?? {}) }, timeoutMs: config.timeoutMs };
}

export function hasCheckinCredential(config: ProviderConfig) {
  return typeof config.cred === "string" && config.cred.trim().length > 0;
}

export function accountCredential(value: unknown) {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 32 * 1024) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || !("username" in parsed) || !("secret" in parsed)
    || typeof parsed.username !== "string" || typeof parsed.secret !== "string"
    || !parsed.username.trim() || !parsed.secret || parsed.username.length > 512 || parsed.secret.length > 16 * 1024
    || /[\x00-\x1f\x7f]/.test(parsed.username) || /[\x00-\x1f\x7f]/.test(parsed.secret)) return null;
  return { username: parsed.username.trim(), secret: parsed.secret };
}

export function validateCheckin(checkin?: false | JsonObject, credential?: unknown): asserts checkin is false | CheckinConfig | undefined {
  if (checkin === undefined || checkin === false) return;
  if (!checkin || typeof checkin !== "object" || Array.isArray(checkin)) throw new Error("checkin 必须是 false 或签到配置对象");
  if (!["preset", "module", "upload", "code"].includes(checkin.type)) throw new Error("checkin.type 必须是 preset、module、upload 或 code");
  if (Object.hasOwn(checkin, "credential") || Object.hasOwn(checkin, "credentials")) throw new Error("签到凭据必须配置在对应 API key 的 cred 字段，不再支持 checkin.credential/credentials");
  if (checkin.refreshToken !== undefined && typeof checkin.refreshToken !== "string") throw new Error("checkin.refreshToken 必须是字符串");
  if (checkin.headers !== undefined) {
    if (!checkin.headers || typeof checkin.headers !== "object" || Array.isArray(checkin.headers)
      || Object.values(checkin.headers).some((value) => typeof value !== "string")) throw new Error("checkin.headers 必须是名称到字符串值的对象");
    if (Object.keys(checkin.headers).some((name) => /^(authorization|x-api-key|api-key|cookie|proxy-authorization)$/i.test(name)))
      throw new Error("checkin.headers 不要包含认证信息或 Cookie，认证请使用 key");
  }
  if (checkin.type === "preset") {
    if (!presets.has(checkin.preset)) throw new Error("checkin.preset 无效");
    if (checkin.targetBalance !== undefined && (typeof checkin.targetBalance !== "number" || !Number.isFinite(checkin.targetBalance) || checkin.targetBalance < 0)) throw new Error("checkin.targetBalance 必须是非负有限数值");
    if (credential !== undefined && typeof credential !== "string") throw new Error(`${checkin.preset} 预设的 API key cred 必须是字符串`);
  } else if (typeof checkin.source !== "string" || !checkin.source.trim()) throw new Error("checkin.source 必须是非空字符串");
  if (checkin.type === "module" && /^[a-z][a-z0-9+.-]*:/i.test(checkin.source.trim()) && !/^[a-z]:[\\/]/i.test(checkin.source.trim())) throw new Error("checkin.source 必须是本地模块路径，不能是 URL");
  if (checkin.timeoutMs !== undefined && (!Number.isSafeInteger(checkin.timeoutMs) || checkin.timeoutMs < 100)) throw new Error("checkin.timeoutMs 必须是至少 100 的整数");
}

export function providerStateDir(config: ProviderConfig, id = config.id!) {
  return resolve(config.stateDir ?? join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "magpie-autocompact", id));
}

export function balanceStyle(config: JsonObject): string {
  const value = config.balance;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (value.type === "preset" && balancePresets.has(value.preset)) return value.preset;
    if (!["code", "upload", "module"].includes(value.type)) throw new Error("balance 必须指定有效预设或自定义方式");
    if (typeof value.source !== "string" || !value.source.trim()) throw new Error("balance.source 必须是非空字符串");
    if (value.type === "module" && /^[a-z][a-z0-9+.-]*:/i.test(value.source.trim()) && !/^[a-z]:[\\/]/i.test(value.source.trim()))
      throw new Error("balance.source 必须是本地模块路径");
    return "custom";
  }
  if (value === undefined || value === true) return defaultBalance;
  if (value === false) return "none";
  if (value === "none" || balancePresets.has(value)) return value;
  throw new Error(`balance 必须是 ${[...balancePresets.keys(), "none"].join("、")} 或布尔值`);
}

export function providerSettings(raw: JsonObject, id: string, supported?: ReadonlySet<Protocol>) {
  const config: ProviderConfig = raw;
  validateProxy(config.proxy);
  validateSummary(config.summary);
  validateCheckin(config.checkin, config.cred);
  validateRetry(config.retry);
  if (config.responses !== undefined && (!config.responses || typeof config.responses !== "object" || Array.isArray(config.responses))) throw new Error("responses 必须是对象");
  if (config.responses?.enabled !== undefined && typeof config.responses.enabled !== "boolean") throw new Error("responses.enabled 必须是布尔值");
  const legacyTimeout = config.responses?.timeoutMs;
  if (legacyTimeout !== undefined && (!Number.isSafeInteger(legacyTimeout) || legacyTimeout < 0)) throw new Error("responses.timeoutMs 必须是非负整数");
  if (config.diagnostics !== undefined && typeof config.diagnostics !== "boolean") throw new Error("diagnostics must be a boolean");
  if (config.stripSubagent !== undefined && typeof config.stripSubagent !== "boolean") throw new Error("stripSubagent 必须是布尔值");
  if (config.useCodexHeaders !== undefined && typeof config.useCodexHeaders !== "boolean") throw new Error("useCodexHeaders 必须是布尔值");
  if (config.useCodexTls !== undefined && typeof config.useCodexTls !== "boolean") throw new Error("useCodexTls 必须是布尔值");
  if (config.http1Only !== undefined && typeof config.http1Only !== "boolean") throw new Error("http1Only 必须是布尔值");
  for (const [key, max] of [["modelCacheHours", 8760], ["balanceCacheMinutes", 525600]] as const) {
    const value = config[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > max)) throw new Error(`${key} 必须是 0–${max} 的整数`);
  }
  if (config.balanceUseWafer !== undefined && typeof config.balanceUseWafer !== "boolean") throw new Error("balanceUseWafer 必须是布尔值");
  const balance = balanceStyle(config);
  rejectProviderBalanceKey(config, id);
  const accounts = config.credentialBindings === undefined && (config.key ?? config.apiKey) !== undefined ? providerAccounts(config, id) : undefined;
  if (config.accountBalanceKey !== undefined) balanceCredential(config.accountBalanceKey, `${id}.key.balance_key`);
  if (config.rejectUnauthorized !== undefined && typeof config.rejectUnauthorized !== "boolean") throw new Error("rejectUnauthorized 必须是布尔值");
  if (config.enableWebSocket !== undefined && typeof config.enableWebSocket !== "boolean") throw new Error("enableWebSocket 必须是布尔值");
  if (config.enableImageReadTool !== undefined && typeof config.enableImageReadTool !== "boolean") throw new Error("enableImageReadTool 必须是布尔值");
  if (config.maxRetainedMessages !== undefined) throw new Error("maxRetainedMessages 已移除，请使用 maxRetainedRatio");
  if (config.maxRetainedRatio !== undefined && (typeof config.maxRetainedRatio !== "number" || !Number.isFinite(config.maxRetainedRatio) || config.maxRetainedRatio <= 0 || config.maxRetainedRatio > 1)) throw new Error("maxRetainedRatio 必须大于 0 且不大于 1");
  if (config.compactionTargetRatio !== undefined && (typeof config.compactionTargetRatio !== "number" || !Number.isFinite(config.compactionTargetRatio)
    || config.compactionTargetRatio <= 0 || config.compactionTargetRatio > 1)) throw new Error("compactionTargetRatio 必须大于 0 且不大于 1");
  if (config.compactionNotice !== undefined && typeof config.compactionNotice !== "boolean") throw new Error("compactionNotice must be a boolean");
  if (config.sessionRotationNotice !== undefined && typeof config.sessionRotationNotice !== "boolean") throw new Error("sessionRotationNotice 必须是布尔值");
  const mode = config.compactionMode;
  if (mode !== undefined && mode !== "off") {
    const modes = Array.isArray(mode) ? mode : [mode];
    if (!modes.length || new Set(modes).size !== modes.length || modes.some(m => !["responses", "model", "pack"].includes(m)))
      throw new Error("compactionMode 必须为 off 或一个或多个不重复的压缩方式（responses、model、pack）");
  }
  const timeout = config.compactionTimeoutMs;
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout !== 0 && timeout < 100)))
    throw new Error("compactionTimeoutMs 必须是 0（不限）或至少 100 的整数");
  if (config.messageLimitFormat !== undefined && !["line", "dialogue"].includes(config.messageLimitFormat)) throw new Error("messageLimitFormat 必须是 line 或 dialogue");
  if (config.sessionRotationFormat !== undefined && !["off", "line", "dialogue", "newSession"].includes(config.sessionRotationFormat)) throw new Error("sessionRotationFormat 必须是 off、dialogue、newSession 或 line");
  const events = config.postCompactionEvents;
  if (events !== undefined && (!Array.isArray(events) || !events.length || new Set(events).size !== events.length
    || events.some((event) => event !== "compaction" && event !== "sessionRotation")))
    throw new Error("postCompactionEvents 必须是非空数组，compaction 和 sessionRotation 各可选一次");
  for (const field of ["contextWindowPrompt", "postCompactionInput"] as const) {
    const value = config[field];
    if (value !== undefined && typeof value !== "boolean" && (typeof value !== "string" || !value.trim()))
      throw new Error(field + " 必须是布尔值或非空字符串");
  }
  if (config.enablePack !== undefined && typeof config.enablePack !== "boolean") throw new Error("enablePack 必须是布尔值");
  if (config.enableSearch !== undefined && typeof config.enableSearch !== "boolean") throw new Error("enableSearch 必须是布尔值");
  const base = new URL(providerBaseURLs(config)[0]);
  const wallet = balancePresets.get(balance)?.metadata;
  if (wallet?.baseURLs && !wallet.baseURLs.includes(base.href.slice(0, -1))) throw new Error(`${wallet.name} 的首个 Base URL 必须是 ${wallet.baseURLs.join(" 或 ")}`);
  if (config.checkin && config.checkin.type === "preset") {
    const { name, baseURLs, credential } = presets.get(config.checkin.preset)!.metadata;
    if (baseURLs && !baseURLs.includes(base.href.slice(0, -1))) throw new Error(`${name} 的首个 Base URL 必须是 ${baseURLs.join(" 或 ")}`);
    if (credential.validateLogin && hasCheckinCredential(config) && !accountCredential(config.cred)) throw new Error(`${name} 的 cred 必须包含用户名和登录口令`);
  }
  const protocol = accounts?.[0].protocols[0] ?? protocolOf(config), { path, npm } = PROTOCOLS[protocol];
  const available = supported ?? new Set(accounts?.flatMap((account) => account.protocols) ?? [protocol]);
  const selectedMode = Array.isArray(mode) && mode.length === 1 ? mode[0] : mode;
  if (selectedMode === "responses" && !available.has("responses")) throw new Error("Responses 压缩仅支持 responses 上游");
  if (config.enableWebSocket === true && !available.has("responses")) throw new Error("enableWebSocket 仅支持 responses 上游");
  if (config.enableSearch === true && !available.has("responses") && !available.has("anthropic")) throw new Error("enableSearch 仅支持 responses 和 anthropic 上游");
  const models: ModelMap = config.models === undefined ? {} : modelMap(config.models);
  for (const [name, model] of Object.entries(models)) {
    const output = model.modalities?.output;
    if (output !== undefined && (!Array.isArray(output) || output.some((kind) => typeof kind !== "string" || !kind.trim()))) throw new Error(`${id}.models.${name}.modalities.output 必须是字符串数组`);
    if (model.keys !== undefined && !(typeof model.keys === "string" && model.keys.trim())
      && !(Array.isArray(model.keys) && model.keys.length && model.keys.every((value) => typeof value === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(value)))) throw new Error(`${id}.models.${name}.keys 必须是 key ID 或非空 key ID 数组`);
  }
  if (config.keyPools !== undefined) throw new Error(`${id}.keyPools 已移除，请将池配置迁移到 key 对象的 keys`);
  if (Object.values(models).some((model) => Object.hasOwn(model, "keyPools") || Object.hasOwn(model, "keyPool"))) throw new Error(`${id}.models.keyPools 已移除，请在 key 中配置账号池`);
  const { key: _key, apiKey: _apiKey, keyPools: _keyPools, cred: _cred, balance_key: _balanceKey, accountBalanceKey: _accountBalanceKey, credentialBindings: _credentialBindings, mode: _mode, maxTurns: _maxTurns, keepTurns: _keepTurns, retry: _retry, ...policyConfig } = config;
  const { checkin: _checkin, advancedAutoCheckin: _advanced, checkinCron: _cron,
    diagnosticsRetentionHours: _retention, ...transportConfig } = policyConfig;
  const policy: StatefulPolicy = { ...transportConfig, protocol, compactionMode: selectedMode, maxMessages: config.maxMessages || undefined, enablePack: config.enablePack ?? true,
    stateful: { enabled: true, url: new URL(path, base).href, maxRequests: config.maxRequests || undefined, timeoutMs: config.timeoutMs } };
  if (protocol !== "responses" && policy.compactionMode === "responses") policy.compactionMode = "off";
  if (protocol === "chat") policy.enableSearch = false;
  const transportOptions = { providers: { [id]: policy } };
  if (config.maxMessages !== undefined && (!Number.isSafeInteger(config.maxMessages) || config.maxMessages < 0 || config.maxMessages > 100000)) throw new Error("maxMessages 必须是 0–100000 的整数，0 关闭消息数限制");
  const validMaxRequests = (value: unknown): value is RequestLimit =>
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100000)
    || (Array.isArray(value) && value.length === 2
      && value.every((n) => typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= 100000)
      && value[0] <= value[1]);
  if (config.maxRequests !== undefined && !validMaxRequests(config.maxRequests)) throw new Error("maxRequests 必须是 0–100000 的整数，或 [最小, 最大] 整数范围（1–100000 且最小不超过最大）；不填或 0 表示不更换 session ID");
  if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || (config.timeoutMs !== 0 && config.timeoutMs < 100))) throw new Error("timeoutMs 必须是 0（不限）或至少 100 的整数");
  const stateDir = providerStateDir(config, id);
  return { baseURL: base.href.replace(/\/$/, ""), models, transportOptions, stateDir,
    config: { ...policyConfig, ...(_key === undefined ? {} : { key: _key }) }, protocol, npm };
}

