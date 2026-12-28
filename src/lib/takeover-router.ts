import { randomUUID } from "node:crypto";
import { PROTOCOLS, retrySettings } from "./provider-config.ts";
import type { ModelConfig, ModelMap, ProviderConfig } from "./provider-config.ts";
import type { ProviderDescriptor } from "./service-contract.ts";
import { clientSessionKey } from "./session-identity.ts";
import { BODY_LIMIT, nonEmptyMessages, readText } from "./session-http.ts";
import { stripNoticeParts } from "./compaction-notice.ts";
import { FAILURE_BODY_LIMIT } from "./request-history.ts";
import { SessionStore, hash } from "./session-store.ts";
import { failureMessage } from "./diagnostics.ts";
import { TAKEOVER_PROVIDER_ID, TAKEOVER_SYNTHETIC_KEY_ID, publicModelId, type TakeoverModelMetadata, type TakeoverRoutingConfig } from "./takeover-config.ts";
import {
  TranslationError, collectStreamResponse, encodeInferenceRequest, encodeInferenceResponse, encodeStream, opaqueSource, parseInferenceRequest,
  parseInferenceResponse, streamEvents, type CanonicalMessage, type CanonicalPart, type CanonicalRequest, type CanonicalResponse,
  type CanonicalStreamEvent,
} from "./protocol-translate.ts";
import type { JsonObject, Protocol } from "./types.ts";

const NAMESPACE = "takeover-routing";

export interface TakeoverProviderView {
  id: string;
  name: string;
  protocol: Protocol;
  config: ProviderConfig;
  accounts: {
    keyId: string;
    authKey: string;
    keys: string[];
    models(signal?: AbortSignal): Promise<ModelMap>;
    forward(key: string, request: Request): Promise<Response>;
  }[];
}

interface CatalogProvider {
  sourceAlias: string;
  provider: TakeoverProviderView;
  accounts: { account: TakeoverProviderView["accounts"][number]; model: ModelConfig }[];
}

interface CatalogEntry {
  alias: string;
  protocol: Protocol;
  model: ModelConfig;
  providers: CatalogProvider[];
}

interface Candidate {
  identity: string;
  providerId: string;
  accountKeyId: string;
  keyHash: string;
  key: string;
  alias: string;
  targetId: string;
  targetProtocol: Protocol;
  targetModel: ModelConfig;
  forward(key: string, request: Request): Promise<Response>;
  retries: number;
  switchKeyRetries?: number;
  pool: boolean;
  retryDelay: { initialDelayMs: number; maxDelayMs: number };
}

interface PreferredKey {
  identity: string;
  providerId: string;
  accountKeyId: string;
  keyHash: string;
  alias: string;
  targetId: string;
  targetProtocol: Protocol;
}

interface SessionRecord extends JsonObject {
  preferred?: PreferredKey;
}

interface HistoryRecord extends JsonObject {
  model: string;
  protocol: Protocol;
  messages: CanonicalMessage[];
  preferred?: PreferredKey;
}

interface ErrorDetail { message: string; status?: number; code?: string }

interface AttemptFailure extends ErrorDetail {
  error: string;
  status: number;
  message: string;
}

interface StreamAttemptFailure extends ErrorDetail {
  error: string;
  parts: CanonicalPart[];
}

interface FailureRecordInput {
  method: string;
  url: string;
  status: number | null;
  contentType: string | null;
  error: string;
  errorMessage: string | null;
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
}

export interface TakeoverFailureSink {
  recordFailure(providerId: string, accountId: string, failure: FailureRecordInput & { at?: number; eventId?: string }): Promise<void>;
}

function jsonError(protocol: Protocol, status: number, message: string, code = "takeover_error") {
  const body = protocol === "anthropic"
    ? { type: "error", error: { type: code, message } }
    : { error: { message, type: code === "invalid_request" ? "invalid_request_error" : "api_error", code } };
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function upstreamMessage(text: string) {
  try {
    const body = JSON.parse(text) as JsonObject;
    const error = body?.error;
    if (error && typeof error === "object" && typeof (error as JsonObject).message === "string") return (error as JsonObject).message as string;
    if (typeof body?.message === "string") return body.message;
  } catch { /* Use the category below. */ }
  return "";
}

function withoutSecrets(text: string, secret?: string) {
  const redacted = text.replace(/(?:Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  return secret ? redacted.split(secret).join("[REDACTED]") : redacted;
}

function errorDetailFromResponse(text: string, status: number, candidate: Candidate): ErrorDetail {
  return { status, message: withoutSecrets(upstreamMessage(text) || `Upstream returned HTTP ${status}`, candidate.key) };
}

function errorDetailFromStream(detail: StreamAttemptFailure, status: number, candidate: Candidate): ErrorDetail {
  const message = detail.message && detail.message !== detail.code ? detail.message : detail.code || `Upstream returned HTTP ${status}`;
  return { status, message: withoutSecrets(message, candidate.key) };
}

function connectionDetail(error: unknown, candidate: Candidate): ErrorDetail {
  const source = (error ?? {}) as { code?: unknown; name?: unknown; message?: unknown; cause?: { code?: unknown; name?: unknown; message?: unknown } };
  const codeValue = source.cause?.code ?? source.code;
  const code = typeof codeValue === "string" && codeValue ? codeValue : undefined;
  const nameValue = source.name ?? source.cause?.name;
  const name = typeof nameValue === "string" && nameValue && nameValue !== "Error" ? nameValue : undefined;
  const message = failureMessage(error) || code || name || "Upstream connection failed";
  return { ...(code || name ? { code: code ?? name } : {}), message: withoutSecrets(message, candidate.key) };
}

function transportFailure(text: string, status: number): (ErrorDetail & { error: string }) | null {
  let parsed: JsonObject;
  try { parsed = JSON.parse(text) as JsonObject; }
  catch { return null; }
  const error = parsed?.error;
  if (!isObject(error) || error.type !== "magpie_autocompact_error" || error.code !== "session_transport_error") return null;
  const reason = typeof error.reason === "string" ? error.reason : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (/cancelled|aborted|abort/i.test(reason) || /\babort/i.test(message)) return { error: "cancelled", status: 499, message: "请求已取消" };
  const code = reason && reason !== "UPSTREAM_CONNECTION_ERROR" && reason !== "other" ? reason
    : /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|ERR_HTTP2_STREAM_ERROR|ERR_HTTP2_SESSION_ERROR|ConnectionClosed|ConnectionReset|TIMEOUT)\b/.exec(message)?.[1];
  const detail = message.replace(/^Session request could not be completed safely(?:\s*\([^)]*\))?(?::\s*)?/, "").trim();
  if (code || status === 502 || reason === "UPSTREAM_CONNECTION_ERROR") return { error: "network_error", status: 502, ...(code ? { code } : {}), message: detail && detail !== code ? detail : code ?? "Upstream connection failed" };
  return null;
}

function redactHeaderRecord(headers: HeadersInit | undefined, secret?: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of new Headers(headers)) {
    const lower = name.toLowerCase();
    const valueText = /authorization|cookie|token|key|secret|registration/i.test(lower) ? "[REDACTED]" : value;
    result[lower] = withoutSecrets(valueText, secret).slice(0, 4096);
  }
  return result;
}

function redactText(secret: string | undefined, text: string, max = FAILURE_BODY_LIMIT) {
  return withoutSecrets(text, secret).slice(0, max);
}

async function readLimitedText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader(), decoder = new TextDecoder(), parts: string[] = [];
  let size = 0;
  const append = (text: string) => {
    if (!text) return;
    const last = parts.at(-1);
    if (last !== undefined && last.length + text.length <= 4096) parts[parts.length - 1] = last + text;
    else parts.push(text);
  };
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (!part.value?.byteLength) continue;
      const remaining = limit - size;
      if (part.value.byteLength > remaining) {
        if (remaining > 0) append(decoder.decode(part.value.subarray(0, remaining), { stream: true }));
        void reader.cancel().catch(() => {});
        break;
      }
      size += part.value.byteLength;
      append(decoder.decode(part.value, { stream: true }));
    }
  } finally {
    try { reader.releaseLock(); } catch { /* The reader may already be cancelled. */ }
  }
  append(decoder.decode());
  return parts.join("");
}


export function publicTakeoverModel(alias: string, metadata: Partial<TakeoverModelMetadata> | undefined, base: ModelConfig, protocol: Protocol): ModelConfig {
  const { keys: _keys, headers: _headers, id: _id, provider: _provider, ...rest } = base;
  const merged: JsonObject = {
    ...rest,
    ...(metadata ? Object.fromEntries(Object.entries(metadata).filter(([key, value]) => key !== "protocol" && value !== undefined)) : {}),
    name: metadata?.name ?? (typeof rest.name === "string" && rest.name ? rest.name : alias),
    tool_call: metadata?.tool_call ?? rest.tool_call ?? true,
    provider: { npm: PROTOCOLS[protocol].npm },
  };
  delete merged.id;
  return merged as ModelConfig;
}

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asMessages(value: unknown): CanonicalMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((message: CanonicalMessage) => {
    if (message.role !== "assistant") return [message];
    const parts = stripNoticeParts(message.parts);
    return parts.length ? [{ ...message, parts }] : [];
  });
}

function responseMessage(response: CanonicalResponse): CanonicalMessage | null {
  const parts = stripNoticeParts(response.parts).flatMap((part): CanonicalPart[] => {
    if (part.type === "text") return part.text ? [part] : [];
    if (part.type === "reasoning") return part.text ? [part] : [];
    if (part.type === "tool_call") return [part];
    return [];
  });
  return parts.length ? { role: "assistant", parts } : null;
}

async function* synthesizeStream(response: CanonicalResponse): AsyncGenerator<CanonicalStreamEvent> {
  let toolIndex = 0;
  for (const part of response.parts) {
    if (part.type === "text") yield { type: "text", text: part.text };
    else if (part.type === "reasoning") yield { type: "reasoning", text: part.text };
    else if (part.type === "tool_call") {
      yield { type: "tool_start", index: toolIndex, id: part.id, name: part.name };
      if (part.arguments) yield { type: "tool_args", index: toolIndex, delta: part.arguments };
      toolIndex++;
    }
  }
  yield { type: "usage", inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens };
  yield { type: "finish", reason: response.finishReason };
}

function modelFingerprint(model: ModelConfig) {
  const { headers: _headers, keys: _keys, ...rest } = model;
  return JSON.stringify(rest);
}

function waitDelay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  if (ms <= 0) return Promise.resolve();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error("aborted")); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
  signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export class TakeoverRouter {
  readonly descriptor: ProviderDescriptor;
  private readonly config: TakeoverRoutingConfig;
  private readonly providers: TakeoverProviderView[];
  private readonly store: SessionStore;
  private readonly started: Promise<void>;
  private readonly providerModels = new Map<string, { promise: Promise<Map<string, ModelMap>>; expires: number }>();
  private readonly failureSink?: TakeoverFailureSink;
  private catalogCache?: Promise<Map<string, CatalogEntry>>;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: { config: TakeoverRoutingConfig; providers: TakeoverProviderView[]; stateDir: string; failureSink?: TakeoverFailureSink }) {
    this.config = options.config;
    this.providers = options.providers;
    this.failureSink = options.failureSink;
    for (const provider of this.providers) for (const account of provider.accounts) for (const key of account.keys) if (key.length > 7) this.secrets.add(key);
    this.store = new SessionStore(options.stateDir);
    this.started = this.store.start();
    this.descriptor = {
      id: TAKEOVER_PROVIDER_ID,
      name: options.config.provider.name ?? "高级供应商",
      npm: PROTOCOLS.responses.npm,
      searches: false,
      manualModels: true,
      usage: false,
      accounts: [{ keyId: TAKEOVER_SYNTHETIC_KEY_ID, authKey: TAKEOVER_PROVIDER_ID, ...(options.config.provider.name ? { name: options.config.provider.name } : {}) }],
    };
  }

  private loadProviderModels(provider: TakeoverProviderView, refresh = false) {
    const cached = refresh ? undefined : this.providerModels.get(provider.id);
    let pending = cached && cached.expires > Date.now() ? cached.promise : undefined;
    if (!pending) {
      pending = (async () => {
        const accounts = new Map<string, ModelMap>();
        await Promise.all(provider.accounts.map(async (account) => {
          try { accounts.set(account.keyId, await account.models()); }
          catch { /* Discovery failures only remove that account's automatic models. */ }
        }));
        return accounts;
      })();
      this.providerModels.delete(provider.id);
      this.providerModels.set(provider.id, { promise: pending, expires: Date.now() + 10 * 60_000 });
      while (this.providerModels.size > 128) {
        const oldest = this.providerModels.keys().next().value;
        if (oldest === undefined) break;
        this.providerModels.delete(oldest);
      }
    }
    return pending;
  }

  private buildCatalog(signal?: AbortSignal, refresh = false) {
    if (refresh) this.providerModels.clear();
    const build = (async () => {
      const result = new Map<string, CatalogEntry>();
      const providerOrder = [...this.providers];
      const loaded = await Promise.all(providerOrder.map(async (provider) => ({ provider, models: await this.loadProviderModels(provider, refresh) })));
      for (const { provider, models } of loaded) {
        signal?.throwIfAborted();
        const byAlias = new Map<string, CatalogProvider["accounts"]>();
        for (const account of provider.accounts) {
          const accountModels = models.get(account.keyId);
          if (!accountModels) continue;
          for (const [alias, model] of Object.entries(accountModels)) {
            let entries = byAlias.get(alias);
            if (!entries) byAlias.set(alias, entries = []);
            entries.push({ account, model });
          }
        }
        for (const [sourceAlias, accounts] of byAlias) {
          const alias = publicModelId(this.config, provider.id, sourceAlias);
          let entry = result.get(alias);
          if (!entry) {
            const base = accounts[0].model;
            const protocol = provider.protocol;
            const override = this.config.metadata.get(alias);
            const publicProtocol = override?.protocol ?? protocol;
            entry = { alias, protocol: publicProtocol, model: publicTakeoverModel(alias, override, base, publicProtocol), providers: [] };
            result.set(alias, entry);
          }
          entry.providers.push({ provider, sourceAlias, accounts });
        }
      }
      return result;
    })();
    return build;
  }

  private catalog(signal?: AbortSignal, refresh = false) {
    if (refresh || !this.catalogCache) {
      const pending = this.buildCatalog(signal, refresh);
      this.catalogCache = pending;
      pending.catch(() => { if (this.catalogCache === pending) this.catalogCache = undefined; });
    }
    return this.catalogCache;
  }

  async registration(signal: AbortSignal) {
    const catalog = await this.catalog(signal, true);
    const models = Object.fromEntries([...catalog.entries()].map(([alias, entry]) => [alias, entry.model])) as ModelMap;
    return { models };
  }

  async models(signal?: AbortSignal) {
    const catalog = await this.catalog(signal, true);
    return Object.fromEntries([...catalog.entries()].map(([alias, entry]) => [alias, entry.model])) as ModelMap;
  }

  private candidatesFor(entry: CatalogEntry): Candidate[] {
    const candidates: Candidate[] = [];
    for (const providerEntry of entry.providers) {
      const provider = providerEntry.provider;
      const pool = Array.isArray(provider.config.key)
        || (!!provider.config.key && typeof provider.config.key === "object" && Object.hasOwn(provider.config.key, "keys"));
      const retry = retrySettings(provider.config, pool);
      for (const { account, model } of providerEntry.accounts) {
        if (!account.keys.length) continue;
        const targetId = model.id ?? providerEntry.sourceAlias;
        const fingerprint = modelFingerprint(model);
        for (const key of account.keys) {
          const keyHash = hash(JSON.stringify([provider.id, account.keyId, key]));
          const identity = hash(JSON.stringify([provider.id, account.keyId, keyHash, entry.alias, targetId, provider.protocol, fingerprint]));
          candidates.push({
            identity, providerId: provider.id, accountKeyId: account.keyId, keyHash, key, alias: entry.alias,
            targetId, targetProtocol: provider.protocol, targetModel: model, forward: account.forward,
            retries: retry.retries, switchKeyRetries: retry.switchKeyRetries, pool,
            retryDelay: { initialDelayMs: retry.initialDelayMs, maxDelayMs: retry.maxDelayMs },
          });
        }
      }
    }
    return candidates;
  }

  private readonly secrets = new Set<string>();

  private scrub(text: string) {
    let result = withoutSecrets(text);
    for (const secret of this.secrets) if (secret.length > 7) result = result.split(secret).join("[REDACTED]");
    return result;
  }

  private reportFailure(candidate: Candidate, request: Request, input: {
    error: string; detail: ErrorDetail; status?: number | null; contentType?: string | null;
    requestHeaders: Record<string, string>; requestBody: string | null;
    responseHeaders?: Record<string, string> | null; responseBody?: string | null;
  }) {
    if (!this.failureSink) return;
    void this.failureSink.recordFailure(TAKEOVER_PROVIDER_ID, `${candidate.providerId}/${candidate.accountKeyId}:${candidate.keyHash}`, {
      at: Date.now(), method: "POST", url: request.url,
      status: input.status ?? null, contentType: input.contentType ?? null,
      error: input.error,
      errorMessage: this.scrub(input.detail.message || input.detail.code || input.error).slice(0, 4096),
      requestHeaders: Object.fromEntries(Object.entries(input.requestHeaders).map(([name, value]) => [name, this.scrub(value)])),
      requestBody: input.requestBody === null ? null : this.scrub(input.requestBody).slice(0, FAILURE_BODY_LIMIT),
      responseHeaders: input.responseHeaders ?? null,
      responseBody: input.responseBody === null || input.responseBody === undefined ? null : this.scrub(input.responseBody).slice(0, FAILURE_BODY_LIMIT),
    }).catch(() => {});
  }

  private preferredFrom(candidate: Candidate): PreferredKey {
    return { identity: candidate.identity, providerId: candidate.providerId, accountKeyId: candidate.accountKeyId, keyHash: candidate.keyHash,
      alias: candidate.alias, targetId: candidate.targetId, targetProtocol: candidate.targetProtocol };
  }

  private async loadRecord<T extends JsonObject>(kind: string, id: string): Promise<T | null> {
    await this.started;
    try { return await this.store.get<T>(NAMESPACE, kind, id); }
    catch { return null; }
  }

  private async putRecord(kind: string, id: string, value: JsonObject) {
    await this.started;
    await this.store.put(NAMESPACE, kind, id, value);
  }

  private async acquire(key: string, signal: AbortSignal): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.queues.get(key) ?? Promise.resolve();
    const current = previous.then(() => gate);
    this.queues.set(key, current);
    let onAbort: (() => void) | undefined;
    const cleanup = () => { if (onAbort) signal.removeEventListener("abort", onAbort); };
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
        onAbort = () => reject(signal.reason ?? new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
        previous.then(() => { cleanup(); resolve(); }, (error) => { cleanup(); reject(error); });
      });
    } catch (error) {
      cleanup();
      release();
      if (this.queues.get(key) === current) this.queues.delete(key);
      throw error;
    }
    return () => {
      release();
      if (this.queues.get(key) === current) this.queues.delete(key);
    };
  }

  async forward(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const match = /^\/internal\/providers\/[^/]+\/accounts\/[^/]+\/v1\/(.*)$/.exec(url.pathname);
    if (!match) return jsonError("responses", 404, "接口不存在", "not_found");
    const suffix = match[1];
    if (request.method === "GET" && /^models(?:\/.*)?$/.test(suffix)) {
      const catalog = await this.catalog(request.signal);
      return Response.json({ object: "list", data: [...catalog.keys()].map((id) => ({ id, object: "model", created: 0, owned_by: TAKEOVER_PROVIDER_ID })) }, { headers: { "cache-control": "no-store" } });
    }
    const routeProtocol: Protocol | undefined = suffix === "responses" ? "responses" : suffix === "chat/completions" ? "chat" : suffix === "messages" ? "anthropic" : undefined;
    if (!routeProtocol) return jsonError("responses", 400, "接管路由只支持 Responses、Chat Completions 和 Anthropic 消息推理", "unsupported_route");
    if (request.method !== "POST") return jsonError(routeProtocol, 405, "仅支持 POST", "method_not_allowed");
    let raw: string;
    try { raw = await readText(request.body, BODY_LIMIT); }
    catch (error) {
      const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 413;
      return jsonError(routeProtocol, status, "请求体过大或无法读取", "body_too_large");
    }
    let body: JsonObject;
    try { body = JSON.parse(raw); if (!isObject(body)) throw new Error("object"); }
    catch { return jsonError(routeProtocol, 400, "请求体必须是 JSON 对象", "invalid_json"); }
    const model = typeof body.model === "string" ? body.model : "";
    if (!model) return jsonError(routeProtocol, 400, "请求缺少 model", "invalid_request");
    const catalog = await this.catalog(request.signal);
    const entry = catalog.get(model);
    if (!entry) return jsonError(routeProtocol, 404, "公开模型不存在或当前没有可用上游", "model_not_found");
    if (entry.protocol !== routeProtocol) return jsonError(routeProtocol, 400, `公开模型 ${model} 使用 ${entry.protocol} 协议，请通过对应接口调用`, "protocol_mismatch");
    // Protocol conversion can merge adjacent assistant messages, obscuring notice prefixes.
    const historyKey = routeProtocol === "responses" ? "input" : "messages";
    const history = body[historyKey];
    if (Array.isArray(history) && history.every(isObject)) body[historyKey] = nonEmptyMessages(history);
    let canonical: CanonicalRequest;
    try { canonical = parseInferenceRequest(entry.protocol, body); }
    catch (error) {
      if (error instanceof TranslationError) return jsonError(routeProtocol, 422, error.message, "unsupported_content");
      throw error;
    }
    const candidates = this.candidatesFor(entry);
    if (!candidates.length) return jsonError(routeProtocol, 503, "没有可用的上游账号或密钥", "no_route");

    const sessionKey = clientSessionKey(request.headers, { ...body, model });
    const referenceKey = canonical.previousResponseId ? "response:" + canonical.previousResponseId : canonical.conversation ? "conversation:" + canonical.conversation : undefined;
    const lockKey = sessionKey ? "session:" + sessionKey : referenceKey ? "reference:" + referenceKey : undefined;
    let release: (() => void) | undefined;
    if (lockKey) {
      try { release = await this.acquire(lockKey, request.signal); }
      catch { return jsonError(routeProtocol, 499, "请求已取消", "cancelled"); }
    }
    let released = false;
    const finish = () => { if (!released) { released = true; release?.(); } };
    try {
      const result = await this.routeRequest({ request, canonical, entry, candidates, sessionKey, routeProtocol });
      if (result.done) void result.done.then(finish, finish);
      else finish();
      return result.response;
    } catch (error) {
      finish();
      if (request.signal.aborted) return jsonError(routeProtocol, 499, "请求已取消", "cancelled");
      if (error instanceof TranslationError) return jsonError(routeProtocol, 422, error.message, "unsupported_content");
      return jsonError(routeProtocol, 502, "接管路由无法完成请求", "takeover_failed");
    }
  }

  private async routeRequest(input: {
    request: Request; canonical: CanonicalRequest; entry: CatalogEntry; candidates: Candidate[]; sessionKey: string | null; routeProtocol: Protocol;
  }): Promise<{ response: Response; done?: Promise<void> }> {
    const { request, canonical, entry, sessionKey, routeProtocol } = input;
    let candidates = input.candidates;
    const responseRecord = canonical.previousResponseId ? await this.loadRecord<HistoryRecord>("response", canonical.previousResponseId) : null;
    if (canonical.previousResponseId && !responseRecord) return { response: jsonError(routeProtocol, 400, "找不到引用的公开响应", "previous_response_not_found") };
    if (responseRecord && responseRecord.model !== entry.alias) return { response: jsonError(routeProtocol, 400, "引用的公开响应不属于当前模型", "previous_response_model_mismatch") };
    const conversationRecord = canonical.conversation ? await this.loadRecord<HistoryRecord>("conversation", canonical.conversation) : null;
    const sessionRecord = sessionKey ? await this.loadRecord<SessionRecord>("session", sessionKey) : null;
    const historyBase: CanonicalMessage[] = responseRecord ? asMessages(responseRecord.messages)
      : conversationRecord ? asMessages(conversationRecord.messages) : [];
    const hasReference = Boolean(responseRecord || conversationRecord);
    const fullMessages: CanonicalMessage[] = hasReference ? [...historyBase, ...canonical.messages] : canonical.messages;
    const preferred = sessionRecord?.preferred ?? responseRecord?.preferred ?? conversationRecord?.preferred;
    if (preferred) {
      const index = candidates.findIndex((candidate) => candidate.identity === preferred.identity
        && candidate.providerId === preferred.providerId && candidate.accountKeyId === preferred.accountKeyId && candidate.keyHash === preferred.keyHash
        && candidate.alias === preferred.alias && candidate.targetId === preferred.targetId && candidate.targetProtocol === preferred.targetProtocol);
      if (index > 0) candidates = [candidates[index], ...candidates.slice(0, index), ...candidates.slice(index + 1)];
    }
    const stream = canonical.stream;
    const publicId = routeProtocol === "responses" ? `resp_${randomUUID().replaceAll("-", "")}` : routeProtocol === "chat" ? `chatcmpl-${randomUUID().replaceAll("-", "")}` : `msg_${randomUUID().replaceAll("-", "")}`;
    const created = Math.floor(Date.now() / 1000);
    let lastFailure: AttemptFailure = { status: 502, message: "没有可用的上游路由", error: "upstream_failed" };
    const baseRequestHeaders = redactHeaderRecord(request.headers);
    const origin = new URL(request.url).origin;
    let lastCandidate: Candidate | undefined;
    let lastRequestText: string | null = null;
    let lastResponseMeta: { status?: number | null; contentType?: string | null; headers?: Record<string, string> | null; body?: string | null } = {};
    const switchKeyRetries = candidates.every((candidate) => candidate.pool) ? candidates[0]?.switchKeyRetries : undefined;
    const maxCandidates = switchKeyRetries !== undefined ? Math.min(candidates.length, switchKeyRetries + 1) : candidates.length;

    const attemptOne = async (candidate: Candidate): Promise<{ response: Response } | { failure: AttemptFailure; retryable: boolean }> => {
      lastCandidate = candidate;
      const targetBody = encodeInferenceRequest({ ...canonical, messages: fullMessages },
        candidate.targetProtocol, candidate.targetId, { maxTokens: candidate.targetModel.limit?.output, source: opaqueSource(candidate.providerId, candidate.targetId) });
      const bodyText = JSON.stringify(targetBody);
      lastRequestText = bodyText;
      lastResponseMeta = {};
      const headers = new Headers(request.headers);
      for (const name of ["content-length", "content-type", "host", "accept", "x-advanced-provider-model", "connection", "transfer-encoding"]) headers.delete(name);
      headers.set("content-type", "application/json");
      headers.set("accept", stream ? "text/event-stream" : "application/json");
      if (candidate.targetProtocol === "anthropic" && !headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
      if (candidate.targetProtocol !== "anthropic") { headers.delete("anthropic-version"); headers.delete("anthropic-beta"); }
      const targetURL = `${origin}/internal/providers/${candidate.providerId}/accounts/${candidate.accountKeyId}/v1/${PROTOCOLS[candidate.targetProtocol].path}`;
      let response: Response;
      try {
        response = await candidate.forward(candidate.key, new Request(targetURL, {
          method: "POST", headers, body: bodyText, signal: request.signal, redirect: "error",
        }));
      } catch (error) {
        if (request.signal.aborted) return { failure: { status: 499, message: "请求已取消", error: "cancelled" }, retryable: false };
        const detail = connectionDetail(error, candidate);
        this.reportFailure(candidate, request, { error: "network_error", detail, status: null, requestHeaders: baseRequestHeaders, requestBody: bodyText });
        return { failure: { status: 502, error: "network_error", code: detail.code, message: detail.message }, retryable: false };
      }
      if (request.signal.aborted) { void response.body?.cancel().catch(() => {}); return { failure: { status: 499, message: "请求已取消", error: "cancelled" }, retryable: false }; }
      if (!response.ok) {
        const text = await readLimitedText(response.body, FAILURE_BODY_LIMIT).catch(() => "");
        const contentTypeHeader = response.headers.get("content-type");
        const headers = redactHeaderRecord(response.headers, candidate.key);
        const body = redactText(candidate.key, text);
        const base = { status: response.status >= 400 && response.status < 600 ? response.status : 502, contentType: contentTypeHeader, headers, body };
        lastResponseMeta = base;
        const transport = transportFailure(text, response.status);
        if (transport) {
          if (transport.error === "cancelled") return { failure: { status: 499, message: "请求已取消", error: "cancelled" }, retryable: false };
          this.reportFailure(candidate, request, { error: transport.error, detail: transport, status: null, requestHeaders: baseRequestHeaders, requestBody: bodyText,
            responseHeaders: headers, responseBody: body });
          return { failure: { status: 502, error: transport.error, code: transport.code, message: transport.message }, retryable: transport.error === "network_error" };
        }
        const detail = errorDetailFromResponse(text, base.status, candidate);
        this.reportFailure(candidate, request, { error: "http_error", detail, status: base.status, contentType: contentTypeHeader,
          requestHeaders: baseRequestHeaders, requestBody: bodyText, responseHeaders: headers, responseBody: body });
        return { failure: { status: base.status, error: "http_error", message: detail.message, code: "http_error" }, retryable: false };
      }
      const contentType = response.headers.get("content-type") ?? "";
      const sse = contentType.includes("text/event-stream");
      const responseHeaders = redactHeaderRecord(response.headers, candidate.key);
      lastResponseMeta = { status: response.status, contentType, headers: responseHeaders };
      if (sse) {
        if (!response.body) {
          const detail = { message: "上游没有返回响应正文" };
          this.reportFailure(candidate, request, { error: "incomplete", detail, status: response.status, contentType, requestHeaders: baseRequestHeaders, requestBody: bodyText, responseHeaders });
          return { failure: { status: 502, error: "incomplete", message: detail.message }, retryable: false };
        }
        const collected = await this.collectSse(candidate.targetProtocol, response.body!);
        if (collected.response) {
          await this.commit({ candidate, canonical, fullMessages, response: collected.response, publicId, routeProtocol, sessionKey, responseRecordId: responseRecord ? canonical.previousResponseId : undefined, conversationId: canonical.conversation });
          if (stream) {
            const events = synthesizeStream(collected.response);
            return { response: new Response(encodeStream(routeProtocol, events, candidate.alias, publicId, created), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" } }) };
          }
          return { response: Response.json(encodeInferenceResponse(routeProtocol, collected.response, entry.alias, publicId, created), { status: 200, headers: { "cache-control": "no-store" } }) };
        }
        const streamFailure = collected.failure!;
        const detail = errorDetailFromStream(streamFailure, response.status, candidate);
        const appended = streamFailure.parts.length ? responseMessage({ parts: streamFailure.parts, finishReason: "stop", usage: { inputTokens: 0, outputTokens: 0 } }) : null;
        if (appended) fullMessages.push(appended);
        lastResponseMeta.body = redactText(candidate.key, collected.raw);
        this.reportFailure(candidate, request, { error: streamFailure.error, detail, status: response.status, contentType,
          requestHeaders: baseRequestHeaders, requestBody: bodyText, responseHeaders, responseBody: redactText(candidate.key, collected.raw) });
        return { failure: { status: detail.status ?? 502, error: streamFailure.error, code: streamFailure.code, message: detail.message }, retryable: true };
      }
      const text = await readLimitedText(response.body, BODY_LIMIT).catch(() => "");
      lastResponseMeta.body = redactText(candidate.key, text);
      let canonicalResponse: CanonicalResponse;
      try {
        const parsed = JSON.parse(text);
        if (!isObject(parsed)) throw new TranslationError("上游响应不是 JSON 对象");
        canonicalResponse = parseInferenceResponse(candidate.targetProtocol, parsed, opaqueSource(candidate.providerId, candidate.targetId));
      } catch (error) {
        const detail = { message: error instanceof TranslationError ? error.message : "上游返回了无效 JSON" };
        this.reportFailure(candidate, request, { error: "http_error", detail, status: response.status, contentType,
          requestHeaders: baseRequestHeaders, requestBody: bodyText, responseHeaders, responseBody: redactText(candidate.key, text) });
        return { failure: { status: 502, error: "http_error", message: detail.message }, retryable: false };
      }
      await this.commit({ candidate, canonical, fullMessages, response: canonicalResponse, publicId, routeProtocol, sessionKey,
        responseRecordId: responseRecord ? canonical.previousResponseId : undefined, conversationId: canonical.conversation });
      if (stream) {
        const events = synthesizeStream(canonicalResponse);
        return { response: new Response(encodeStream(routeProtocol, events, candidate.alias, publicId, created), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store" } }) };
      }
      return { response: Response.json(encodeInferenceResponse(routeProtocol, canonicalResponse, entry.alias, publicId, created), { status: 200, headers: { "cache-control": "no-store" } }) };
    };

    for (let candidateIndex = 0; candidateIndex < maxCandidates; candidateIndex++) {
      const candidate = candidates[candidateIndex];
      let inPlace = 0;
      while (true) {
        if (request.signal.aborted) return { response: jsonError(routeProtocol, 499, "请求已取消", "cancelled") };
        let outcome: { response: Response } | { failure: AttemptFailure; retryable: boolean };
        try { outcome = await attemptOne(candidate); }
        catch (error) {
          if (error instanceof TranslationError) { lastFailure = { status: 422, message: error.message, error: "translation_error" }; break; }
          throw error;
        }
        if ("response" in outcome) return { response: outcome.response };
        lastFailure = outcome.failure;
        if (lastFailure.error === "cancelled") return { response: jsonError(routeProtocol, 499, "请求已取消", "cancelled") };
        if (outcome.retryable && inPlace < candidate.retries) {
          inPlace++;
          const delay = Math.min(candidate.retryDelay.maxDelayMs, candidate.retryDelay.initialDelayMs === 0 ? 0 : candidate.retryDelay.initialDelayMs * 2 ** Math.min(inPlace - 1, 31));
          try { await waitDelay(delay, request.signal); } catch { return { response: jsonError(routeProtocol, 499, "请求已取消", "cancelled") }; }
          continue;
        }
        break;
      }
    }
    if (request.signal.aborted) return { response: jsonError(routeProtocol, 499, "请求已取消", "cancelled") };
    const status = lastFailure.status >= 400 && lastFailure.status < 600 ? lastFailure.status : 502;
    if (lastCandidate) {
      this.reportFailure(lastCandidate, request, {
        error: "upstream_failed", detail: lastFailure, status, contentType: lastResponseMeta.contentType ?? null,
        requestHeaders: baseRequestHeaders, requestBody: lastRequestText,
        responseHeaders: lastResponseMeta.headers ?? null, responseBody: lastResponseMeta.body ?? null,
      });
    }
    return { response: jsonError(routeProtocol, status, lastFailure.message, "upstream_failed") };
  }

  private async collectSse(targetProtocol: Protocol, body: ReadableStream<Uint8Array>): Promise<{
    response?: CanonicalResponse; failure?: StreamAttemptFailure; raw: string;
  }> {
    const reader = body.getReader(), decoder = new TextDecoder();
    const maxBytes = 256 * 1024;
    let raw = "", rawBytes = 0, truncated = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) { controller.close(); return; }
          if (!truncated) {
            rawBytes += next.value.byteLength;
            raw += decoder.decode(next.value, { stream: true });
            if (rawBytes > maxBytes) { raw = raw.slice(0, maxBytes); truncated = true; }
          }
          controller.enqueue(next.value);
        } catch (error) { controller.error(error); }
      },
      async cancel(reason) { await reader.cancel(reason).catch(() => {}); },
    });
    const parts: CanonicalPart[] = [], tools = new Map<number, Extract<CanonicalPart, { type: "tool_call" }>>();
    const usage = { inputTokens: 0, outputTokens: 0 };
    let finish: CanonicalResponse["finishReason"] | undefined;
    let failure: StreamAttemptFailure | undefined;
    let collected = 0;
    const append = (value: string): boolean => {
      collected += value.length;
      if (collected <= BODY_LIMIT) return true;
      failure ??= { error: "incomplete", message: "上游响应超过大小限制", parts };
      return false;
    };
    try {
      for await (const event of streamEvents(targetProtocol, stream)) {
        if (failure) break;
        if (event.type === "text") {
          const last = parts.at(-1);
          if (!append(event.text)) break;
          if (last?.type === "text") last.text += event.text; else if (event.text) parts.push({ type: "text", text: event.text });
        } else if (event.type === "reasoning") {
          const last = parts.at(-1);
          if (!append(event.text)) break;
          if (last?.type === "reasoning") last.text += event.text; else if (event.text) parts.push({ type: "reasoning", text: event.text });
        } else if (event.type === "tool_start") {
          const tool: Extract<CanonicalPart, { type: "tool_call" }> = { type: "tool_call", id: event.id, name: event.name, arguments: "" };
          parts.push(tool); tools.set(event.index, tool);
        } else if (event.type === "tool_args") {
          const tool = tools.get(event.index);
          if (tool) { if (!append(event.delta)) break; tool.arguments += event.delta; }
        } else if (event.type === "usage") {
          if (event.inputTokens !== undefined) usage.inputTokens = event.inputTokens;
          if (event.outputTokens !== undefined) usage.outputTokens = event.outputTokens;
        } else if (event.type === "finish") { finish = event.reason; break; }
        else if (event.type === "error") { failure = { error: "sse_error", message: event.message, parts }; break; }
      }
    } catch (error) {
      if (!failure) {
        if (error instanceof TranslationError) failure = { error: "incomplete", message: error.message, parts };
        else {
          const source = (error ?? {}) as { code?: unknown; name?: unknown; message?: unknown; cause?: { code?: unknown; name?: unknown } };
          const codeValue = source.cause?.code ?? source.code ?? source.name;
          const code = typeof codeValue === "string" && codeValue && codeValue !== "Error" ? codeValue : undefined;
          const message = failureMessage(error) || code || "上游流读取失败";
          failure = { error: "incomplete", message, ...(code ? { code } : {}), parts };
        }
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
    if (!failure && !finish) failure = { error: "incomplete", message: "上游流在结束前中断", parts };
    if (failure) return { failure, raw };
    return { response: { parts, finishReason: finish!, usage }, raw };
  }

  private async commit(input: {
    candidate: Candidate; canonical: CanonicalRequest; fullMessages: CanonicalMessage[]; response: CanonicalResponse; publicId: string;
    routeProtocol: Protocol; sessionKey: string | null; responseRecordId?: string; conversationId?: string;
  }) {
    const { candidate, canonical, fullMessages, response, publicId, routeProtocol, sessionKey, conversationId } = input;
    const preferred = this.preferredFrom(candidate);
    const message = responseMessage(response);
    const nextMessages = message ? [...fullMessages, message] : [...fullMessages];
    if (routeProtocol === "responses") {
      await this.putRecord("response", publicId, { model: candidate.alias, protocol: routeProtocol, messages: nextMessages, preferred });
    }
    if (conversationId) {
      await this.putRecord("conversation", conversationId, { model: candidate.alias, protocol: routeProtocol, messages: nextMessages, preferred });
    }
    if (sessionKey) {
      await this.putRecord("session", sessionKey, { preferred });
    }
  }

  async catalogSummary() {
    const catalog = await this.catalog(undefined, true);
    return Object.fromEntries([...catalog.entries()].map(([alias, entry]) => [alias, {
      sourceAlias: entry.providers[0].sourceAlias,
      providers: entry.providers.map((item) => item.provider.id),
      protocols: [...new Set(entry.providers.map((item) => item.provider.protocol))],
      protocol: entry.protocol,
    }]));
  }

  async retire() {
    await this.started.catch(() => {});
  }
}
