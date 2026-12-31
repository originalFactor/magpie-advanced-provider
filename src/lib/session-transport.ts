import { randomInt, randomUUID } from "node:crypto";
import type { JsonObject } from "./types.ts";
import type { PolicyOptions, RequestLimit, StatefulPolicy } from "./core.ts";
import type { CompactedBody, CompactionCallbacks, SummaryPayload } from "./session-compaction.ts";
import type { ModelMap, ProviderConfig, SummaryTarget } from "./provider-config.ts";
import type { Affinity, AffinityBinding, UpstreamAttribution, UpstreamFallback, UpstreamInit } from "./upstream-fallback.ts";
import { WebSocketUnavailableError, type UpstreamWebSocket } from "./upstream-websocket.ts";
import { ProviderCapabilities, unsupportedCapability, type CapabilityScope, type NativeCapability } from "./provider-capabilities.ts";
import type { StreamOutput } from "./session-http.ts";
import type { IdleTimeout, Progress, TransportFetch } from "./session-request.ts";
import type { ProgressPrefix, StreamPrefix } from "./session-stream-prefix.ts";
import { hasPendingTools, policies, rotationCompactionFormat, within } from "./core.ts";
import { appendUserInput, hasCurrentUserInput, postCompactionItem, compactSession, CompactionError, COMPACTED_CURRENT_INPUT, COMPACTION_KIND, REUSABLE_INPUT } from "./session-compaction.ts";
import { compactMessages } from "./message-compaction.ts";
import { summaryMessages } from "./summary-input.ts";
import { compactionNotice } from "./compaction-notice.ts";
import { PROTOCOLS, protocolOf, accountHeaders, providerSettings, resolveSummaryProvider } from "./provider-config.ts";
import { readNativeResponse } from "./native.ts";
import { historyCache, inputDigest } from "./history-cache.ts";
import { transformIR } from "./codex-ir.ts";
import { inboundIR } from "./gateway-ir.ts";
import { applyHeaderOverrides, clientSessionKey, mappedRequest } from "./session-identity.ts";
import { SessionStore, SessionLocks, hash } from "./session-store.ts";
import { createDiagnosticLog, failureCode, failureDetails, failureMessage } from "./diagnostics.ts";
import { CapabilityUnavailableError, createUpstreamFallback } from "./upstream-fallback.ts";
import { HTTPError, idleTimeout, fetchProgress } from "./session-request.ts";
import { failureTrace } from "./failure-trace.ts";
import { FAILURE_BODY_LIMIT } from "./request-history.ts";
import { BODY_LIMIT, headersFrom, jsonReply, readText, readBytes, readJSON, readBodyPrefix, requireUpstreamSuccess, upstreamError, errorBody, inputItems, emptyMessage, nonEmptyMessages, withContextWindowPrompt, clientReply, outputStream, copyBody, relaySSE, relayMessageSSE, replyFailed } from "./session-http.ts";
import { progressPrefix, prefixes, writeStreamError, withKeepalive } from "./session-stream-prefix.ts";
import { rewriteImageReadTool } from "./image-read-tool.ts";
import { createCodexFetch } from "./codex-fetch.ts";

const TERMINAL_STATUS = new Set(["completed", "incomplete", "failed", "cancelled"]);
const CONVERSATION_ITEM_LIMIT = 10_000;
const CONVERSATION_BYTE_LIMIT = 64 * 1024 * 1024;
const ROTATION_VERSION = 1;

export interface FailureCapture {
  providerId: string;
  accountId: string;
  at: number;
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

export interface SessionTransport {
  store: SessionStore;
  fetch(provider: string, input: RequestInfo | URL, init?: RequestInit, onUpstreamAttribution?: UpstreamAttribution): Promise<Response>;
  close(): Promise<void>;
}

interface FailureCaptureSink {
  recordFailure(providerId: string, accountId: string, failure: Omit<FailureCapture, "providerId" | "accountId">): Promise<void>;
}

interface FailureAttempt {
  provider: string;
  accountId?: string;
  method: string;
  url: string;
  requestHeaders?: HeadersInit;
  requestBody: string | null;
  status?: number;
  contentType?: string;
  responseHeaders?: HeadersInit;
  responseBody?: string | null;
}

interface TransportDependencies {
  projected?: boolean;
  stateDir: string;
  fetchImpl?: TransportFetch;
  summaryProviders?: Record<string, ProviderConfig>;
  upstreams?: Map<string, UpstreamFallback>;
  upstreamWebSockets?: Map<string, UpstreamWebSocket>;
  capabilityStores?: Map<string, ProviderCapabilities>;
  failureSink?: FailureCaptureSink;
  failureAccountId?: (provider: string, key?: string) => string;
  redact?: (provider: string, text: string) => string;
  randomIntImpl?: (min: number, maxExclusive: number) => number;
}

interface Route {
  policy: StatefulPolicy;
  target: SummaryTarget | null;
  models: ModelMap;
  scope: string | null;
}

interface Client {
  deliver(response: Response): void;
  output?: WritableStreamDefaultWriter<Uint8Array>;
  prefix?: StreamPrefix | null;
}

type CompactionRun = (progress: Progress | undefined, callbacks: CompactionCallbacks) => Promise<CompactedBody | null>;
interface RotationRecord {
  rotationVersion?: number;
  requests?: number;
  requestLimit?: number;
  upstreamSessionId?: string;
}
// The provider assigns input IDs. Bind provisional positions on the first read,
// before any deletion can move another user's message into the same position.
type InputEdits = Record<string, { digest: string; original?: JsonObject }>;

function restoreConversationInput(items: JsonObject[], record: { inputEdits?: InputEdits }) {
  const edits = record.inputEdits;
  if (!edits) return items;
  const bound: InputEdits = {};
  const history = items.flatMap((item, index) => {
    const key = `id:${item.id}`;
    const edit = edits[key] ?? edits[index];
    if (!edit || item.role !== "user" || inputDigest(item) !== edit.digest) return [item];
    if (item.id) bound[key] = edit;
    return edit.original ? [edit.original] : [];
  });
  record.inputEdits = bound;
  return history;
}

interface Conversation extends RotationRecord {
  upstreamId: string;
  inputEdits?: InputEdits;
  pending?: RotationRecord & {
    id?: string;
    upstreamId?: string;
    inputEdits?: InputEdits;
    affinityId?: string;
    history: JsonObject[];
    upstreamLength?: number;
    historyComplete: boolean;
    original: JsonObject;
  };
}

function pickRequestLimit(limit: RequestLimit | undefined, draw: (min: number, maxExclusive: number) => number): number | undefined {
  if (limit === undefined) return undefined;
  if (typeof limit === "number") return limit;
  return limit[0] === limit[1] ? limit[0] : draw(limit[0], limit[1] + 1);
}

function validStoredRequestLimit(stored: unknown, limit: RequestLimit | undefined): number | undefined {
  if (!Array.isArray(limit)) return undefined;
  return typeof stored === "number" && Number.isSafeInteger(stored) && stored >= limit[0] && stored <= limit[1] ? stored : undefined;
}

function storedRotationState(record: RotationRecord | null, limit?: RequestLimit) {
  if (record?.rotationVersion !== ROTATION_VERSION) return { requests: 0, upstreamSessionId: undefined, requestLimit: undefined };
  return {
    requests: record.requests ?? 0,
    upstreamSessionId: limit === undefined ? undefined : record.upstreamSessionId,
    requestLimit: validStoredRequestLimit(record.requestLimit, limit),
  };
}

export async function createSessionTransport(options: PolicyOptions,
  { stateDir, projected = false, fetchImpl = fetch, summaryProviders = {}, upstreams: supplied, upstreamWebSockets, capabilityStores = new Map(), failureSink, failureAccountId, redact = (_, text) => text, randomIntImpl = randomInt }: TransportDependencies): Promise<SessionTransport> {
  const upstreams = supplied ?? new Map(Object.entries(summaryProviders).filter(([, config]) => config.enabled !== false)
    .map(([id, config]) => [id, createUpstreamFallback(config, id)]));
  const store = new SessionStore(stateDir), locks = new SessionLocks(stateDir);
  const configured = new Map<string, Route>();
  const httpClients = new Map<StatefulPolicy | SummaryTarget, ReturnType<typeof createCodexFetch>>();
  for (const [id, policy] of policies(options)) {
    if (policy.stateful?.enabled !== true) continue;
    if (!capabilityStores.has(id)) capabilityStores.set(id, new ProviderCapabilities(stateDir, id));
    const target = resolveSummaryProvider(policy.summary, id, summaryProviders, policy.compactionMode, policy.stateful.maxRequests ? policy.sessionRotationFormat : undefined);
    const local = Object.hasOwn(summaryProviders, id) ? providerSettings(summaryProviders[id], id) : null;
    const identity = target && upstreams.get(target.id)?.identityScope;
    // Keep credentials only in memory; cache scope contains a digest alone.
    const scope = target ? hash(JSON.stringify(identity ? [target, identity] : target))
      : local ? hash(JSON.stringify({ models: local.models })) : null;
    configured.set(id, { policy: policy as StatefulPolicy, target, models: local?.models ?? {}, scope });
  }
  await store.start();
  const reportFailure = async (provider: string, attempt: FailureAttempt, error: string, errorMessage: string | null, accountId?: string) => {
    if (!failureSink) return;
    try {
      const resolvedAccountId = accountId ?? attempt.accountId ?? "unknown";
      await failureSink.recordFailure(provider, resolvedAccountId, { at: Date.now(), method: attempt.method, url: attempt.url,
        status: attempt.status ?? null, contentType: attempt.contentType ?? null, error,
        errorMessage: errorMessage === null ? null : redactText(provider, errorMessage, 4096),
        requestHeaders: attempt.requestHeaders === undefined ? null : redactHeaders(provider, attempt.requestHeaders),
        requestBody: attempt.requestBody === null ? null : redactText(provider, attempt.requestBody),
        responseHeaders: attempt.responseHeaders === undefined ? null : redactHeaders(provider, attempt.responseHeaders),
        responseBody: attempt.responseBody == null ? null : redactText(provider, attempt.responseBody) });
    } catch { /* request accounting must never break inference */ }
  };
  const redactText = (provider: string, text: string, max = FAILURE_BODY_LIMIT) =>
    redact(provider, text).split("\n").map((line) => line.replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]")).join("\n").slice(0, max);
  const redactHeaders = (provider: string, headers: HeadersInit | undefined) => {
    const result: Record<string, string> = {};
    for (const [name, value] of new Headers(headers)) {
      const lower = name.toLowerCase();
      const valueText = /authorization|cookie|token|key|secret|registration/i.test(lower) ? "[REDACTED]" : value;
      result[lower] = redactText(provider, valueText, 4096);
    }
    return result;
  };
  const bodyPreview = (body: unknown): string | null => {
    if (typeof body === "string") return body.length <= FAILURE_BODY_LIMIT ? body : null;
    if (body instanceof Uint8Array) return body.byteLength <= FAILURE_BODY_LIMIT ? new TextDecoder().decode(body) : null;
    if (body instanceof ArrayBuffer) return body.byteLength <= FAILURE_BODY_LIMIT ? new TextDecoder().decode(new Uint8Array(body)) : null;
    if (body && typeof body === "object" && Object.getPrototypeOf(body) === Object.prototype) {
      try {
        const text = JSON.stringify(body);
        return text !== undefined && text.length <= FAILURE_BODY_LIMIT ? text : null;
      } catch { return null; }
    }
    return null;
  };
  const failureAttempt = (provider: string, method: string, url: string, headers: HeadersInit | undefined, body: unknown, accountId?: string): FailureAttempt =>
    ({ provider, accountId, method, url: String(url), requestHeaders: headers, requestBody: bodyPreview(body) });
  const responseFailure = (attempt: FailureAttempt, response: Response, body: string | null): FailureAttempt => ({
    ...attempt, status: response.status, contentType: response.headers.get("content-type") ?? undefined,
    responseHeaders: response.headers, responseBody: body,
  });

  async function handle(req: Request, provider: string, context: Route, client: Client, controller: AbortController,
    requestTimeout: IdleTimeout, diagnostic?: ReturnType<typeof createDiagnosticLog>, onUpstreamAttribution?: UpstreamAttribution,
    incomingAccountId?: string, requestContext?: { accountId?: string; provider: string }) {
    const { deliver } = client;
    const { policy } = context;
    const protocol = protocolOf(policy), endpoint = PROTOCOLS[protocol].path;
    const upstreamURL = new URL(policy.stateful.url), path = new URL(req.url);
    const basePath = upstreamURL.pathname.slice(0, -endpoint.length);
    if (path.origin !== upstreamURL.origin || !path.pathname.startsWith(basePath)) throw new HTTPError(400, "invalid_endpoint", "Request must target the configured upstream");
    const route = path.pathname.slice(basePath.length);
    const searchEnabled = policy.enableSearch === true;
    const imageRoute = protocol !== "anthropic" && (route === "images/generations" || route === "images/edits");
    if (imageRoute) {
      if (req.method !== "POST") throw new HTTPError(405, "method_not_allowed", "Images only supports POST");
    } else if (protocol === "responses" && !/^(responses(?:\/.*)?|conversations(?:\/.*)?|models(?:\/.*)?)$/.test(route)
      && !(searchEnabled && route === "alpha/search")) throw new HTTPError(404, "not_found", "Unknown or disabled provider route");
    else if (protocol !== "responses" && route !== endpoint && !/^models(?:\/.*)?$/.test(route)) throw new HTTPError(400, "unsupported_protocol_route", "This upstream only supports its configured message endpoint; native Responses compaction is disabled");
    let headers = headersFrom(req.headers);
    if (policy.stateful.apiKeyEnv) {
      const key = process.env[policy.stateful.apiKeyEnv];
      if (!key) throw new HTTPError(503, "missing_credential", "Configured upstream credential is unavailable");
      headers = accountHeaders(headers, key, protocol);
    }
    const stream = (response: Response) => {
      const output = outputStream(response, deliver, controller, requestSignal);
      client.output = output; return output;
    };
    const identityHeaders = [...new Set(["authorization", "api-key", "x-api-key", "openai-organization", "openai-project", ...(policy.stateful.identityHeaders ?? [])])];
    // Tenant identity comes from configured credentials (the entire pool when
    // fallback is enabled), never a client session name. Only digests go on disk.
    const identity = [provider, upstreamURL.toString(), identityHeaders.map((x) => [x.toLowerCase(), headers.get(x) ?? ""])];
    const identityScope = upstreams.get(provider)?.identityScope;
    if (identityScope) identity.push(identityScope);
    const namespace = hash(JSON.stringify(identity));
    // Locally generated calls and direct transport users have no gateway projection.
    function localIR(body: JsonObject, source: Headers, target: SummaryTarget | null, kind: "turn" | "compaction" | "auxiliary" = "compaction") {
      const config = target ?? policy;
      if (!config.useCodexHeaders && !config.stripSubagent) return body;
      const ir = inboundIR(protocolOf(config), body, source);
      const result = kind === "auxiliary" ? transformIR(ir, { stripSubagent: true }, namespace)
        : transformIR(ir, config, target ? context.scope! : namespace, kind);
      applyHeaderOverrides(source, result.overrides);
      return result.body;
    }
    if (!identityHeaders.some((x) => headers.get(x)) && policy.stateful.allowUnauthenticated !== true) throw new HTTPError(401, "missing_credential", "Server sessions require an upstream credential");
    const signal = requestTimeout.signal;
    const requestSignal = signal;
    const runSerialized = <T>(key: string | undefined, fn: () => Promise<T> | T): Promise<T> =>
      key ? locks.run(key, signal, fn) : Promise.resolve().then(fn);
    const requestLimit = policy.stateful.maxRequests;
    const compactionTimeout = policy.compactionTimeoutMs ?? policy.summary?.timeoutMs ?? policy.responses?.timeoutMs ?? 25000;
    const compressOnRotation = requestLimit !== undefined && rotationCompactionFormat(policy) !== undefined;
    const compressionEnabled = policy.maxMessages !== undefined || compressOnRotation;
    let upstreamSessionId: string | undefined, rotatedSessionId: string | undefined;
    let upstreamCalls = 0, rotated = false;
    let currentRequestLimit: number | undefined = typeof requestLimit === "number" ? requestLimit : undefined;
    const ensureRequestLimit = () => currentRequestLimit ??= pickRequestLimit(requestLimit, randomIntImpl);
    let persistedRequests = 0, persistedUpstreamSessionId: string | undefined, persistedRequestLimit = currentRequestLimit;
    let persistUpstreamRotation: (() => Promise<void>) | undefined;
    const rotationLimitField = (limitValue = currentRequestLimit) =>
      Array.isArray(requestLimit) && limitValue !== undefined ? { requestLimit: limitValue } : {};
    const rotateUpstreamSession = () => {
      upstreamSessionId = randomUUID();
      rotatedSessionId = upstreamSessionId;
      rotated = true;
      upstreamCalls = 0;
      currentRequestLimit = pickRequestLimit(requestLimit, randomIntImpl);
    };
    const rotateIfExhausted = () => {
      const limit = ensureRequestLimit();
      if (limit !== undefined && upstreamCalls >= limit) rotateUpstreamSession();
    };
    // Counted compaction calls can use the last request of a generation.
    const willRotate = (additionalCalls: number) => {
      if (rotated) return true;
      const limit = ensureRequestLimit();
      return limit !== undefined && upstreamCalls + additionalCalls >= limit;
    };
    const shouldCompact = (items: JsonObject[], replayed: boolean) => !within(items, protocol, policy)
      || (compressOnRotation && willRotate(0) && !replayed);
    const onRotation = policy.postCompactionInput && policy.postCompactionEvents?.includes("sessionRotation");
    const rotationInput = (history: JsonObject[], replayed: boolean) => {
      if (!rotated || !onRotation || (replayed && hasCurrentUserInput(history)) || hasPendingTools(history, protocol)) return;
      return postCompactionItem(policy.postCompactionInput);
    };
    const countUpstreamCall = async () => {
      upstreamCalls++;
      // A temporary summary session must not replace the conversation if rebuilding fails.
      if (!rotated || !compressOnRotation) await persistUpstreamRotation?.();
    };
    let affinity: Affinity | undefined, affinityId: string | undefined, affinityPersistent = false;
    let resetGenerationCounters: (() => void) | undefined;
    const affinityEnabled = upstreams.get(provider)?.affinityEnabled === true;
    const rotationState = (record: RotationRecord | null, limit?: RequestLimit) => {
      const state = storedRotationState(record, limit), id = affinity?.binding?.upstreamSessionId;
      // HTTP-successful key/generation changes outlive a failed inference body.
      // Counters from the previous generation must not rotate this one again.
      return id && state.upstreamSessionId !== id ? { requests: 0, upstreamSessionId: id, requestLimit: undefined } : state;
    };
    async function loadAffinity(id: string, persistent = true) {
      if (!affinityEnabled) return;
      affinityId = id; affinityPersistent = persistent;
      affinity = { binding: persistent ? await store.get<AffinityBinding>(namespace, "affinity", id) : null,
        prepare(init, candidate, keyChanged) {
          const sessionId = keyChanged ? randomUUID() : rotatedSessionId ?? affinity?.binding?.upstreamSessionId ?? upstreamSessionId;
          if (!sessionId) return { init };
          const payload = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
          const mapped = mappedRequest(init.headers, payload, sessionId);
          return { upstreamSessionId: sessionId, init: { ...init, headers: mapped.headers,
            body: mapped.payload === undefined ? init.body : JSON.stringify(mapped.payload) } };
        },
        onSuccess(binding) {
          if (binding.upstreamSessionId && binding.upstreamSessionId !== upstreamSessionId) resetGenerationCounters?.();
          upstreamSessionId = binding.upstreamSessionId;
          rotatedSessionId = undefined;
          return affinityPersistent ? store.put(namespace, "affinity", id, binding) : undefined;
        } };
    }
    async function persistAffinity() {
      if (!affinity || affinityPersistent || !affinity.binding) return;
      affinityPersistent = true;
      await store.put(namespace, "affinity", affinityId!, affinity.binding);
    }
    // Encrypted prefixes belong to the producing session/key. Anonymous
    // multi-key replays cannot safely claim that identity, so skip their cache.
    const affinityScope = (scope: string | null) => affinityEnabled ? hash(JSON.stringify([scope, affinityId])) : scope;
    const trackResponse = (provider: string, attempt: FailureAttempt, response: Response, accountId?: string) => {
      if (!response.body) return response;
      const reader = response.body.getReader(), decoder = new TextDecoder();
      const eventErrorText = (value: unknown): string => {
        if (typeof value === "string") return value.trim();
        if (!value || typeof value !== "object" || Array.isArray(value)) return "";
        const record = value as JsonObject;
        return eventErrorText(record.message) || eventErrorText(record.code) || eventErrorText(record.type);
      };
      const recentChunks: string[] = [];
      let recentLength = 0, recorded = false, successful = false, pendingCR = false, stopReason: string | undefined;
      let lineChunks: string[] = [], lineLength = 0, lineOverflow = false;
      let frameEvent = "", frameData = "", frameTruncated = false, frameHasData = false;
      const pushRecent = (text: string) => {
        if (!text) return;
        if (text.length >= FAILURE_BODY_LIMIT) {
          recentChunks.length = 0;
          recentChunks.push(text.slice(-FAILURE_BODY_LIMIT));
          recentLength = FAILURE_BODY_LIMIT;
          return;
        }
        const last = recentChunks.at(-1);
        if (last !== undefined && last.length + text.length <= 4096) recentChunks[recentChunks.length - 1] = last + text;
        else recentChunks.push(text);
        recentLength += text.length;
        while (recentLength > FAILURE_BODY_LIMIT) {
          const first = recentChunks[0]!;
          const excess = recentLength - FAILURE_BODY_LIMIT;
          if (first.length <= excess) {
            recentChunks.shift();
            recentLength -= first.length;
          } else {
            recentChunks[0] = first.slice(excess);
            recentLength -= excess;
          }
        }
      };
      const recentText = () => recentChunks.join("");
      const record = async (body: string, status: "sse_error" | "incomplete", detail?: string) => {
        if (recorded || successful) return; recorded = true;
        await reportFailure(provider, responseFailure(attempt, response, body), status,
          detail?.trim() || (status === "sse_error" ? "上游返回了 SSE 错误事件" : "流在上游返回终态前中断"), accountId);
      };
      const appendData = (value: string) => {
        if (value.startsWith(" ")) value = value.slice(1);
        if (!value) return;
        if (frameData.length < FAILURE_BODY_LIMIT) {
          const remaining = FAILURE_BODY_LIMIT - frameData.length;
          if (value.length > remaining) { frameData += value.slice(0, remaining); frameTruncated = true; }
          else frameData += value;
        } else frameTruncated = true;
      };
      const resetFrame = () => { frameEvent = ""; frameData = ""; frameTruncated = false; frameHasData = false; };
      const finishFrame = () => {
        const eventName = frameEvent, data = frameData, truncated = frameTruncated;
        resetFrame();
        if (!data) return;
        if (!truncated && data === "[DONE]") { successful = true; return; }
        let event: JsonObject | undefined;
        if (!truncated) {
          try {
            const parsed: unknown = JSON.parse(data);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) event = parsed as JsonObject;
          } catch { /* A malformed frame cannot report a terminal state. */ }
        }
        let eventType = event && typeof event.type === "string" ? event.type : eventName;
        if (!eventType && data.startsWith("{")) {
          const match = /"type"\s*:\s*"([^"]+)"/.exec(data.slice(0, 512));
          if (match) eventType = match[1];
        }
        if (event) {
          const reply = event.response && typeof event.response === "object" ? event.response as JsonObject : event;
          if (typeof event.delta?.stop_reason === "string") stopReason = event.delta.stop_reason;
          const terminal = eventType === "response.completed" || eventType === "response.incomplete"
            || eventType === "message_stop" && !!stopReason
            || eventType === "finish" || Array.isArray(event.choices) && event.choices.every((choice: JsonObject) => choice && typeof choice === "object" && choice.finish_reason);
          if (eventType === "error" || eventType === "response.failed" || eventType === "response.cancelled"
            || reply.type === "error" || reply.type === "response.failed" || reply.type === "response.cancelled"
            || reply.error || reply.status === "failed" || reply.status === "cancelled") {
            if (!successful) void record(recentText(), "sse_error", eventErrorText(reply.error) || eventErrorText(event.error) || eventErrorText(event.message));
          } else if (terminal && !successful) successful = true;
          return;
        }
        if (eventType === "response.completed" || eventType === "response.incomplete"
          || eventType === "finish" || eventType === "message_stop" && !!stopReason) {
          if (!successful) successful = true;
        } else if (eventType === "error" || eventType === "response.failed" || eventType === "response.cancelled") {
          if (!successful) void record(recentText(), "sse_error");
        }
      };
      const consumeLine = (line: string, overflow: boolean) => {
        if (!line && !overflow) { finishFrame(); return; }
        if (line.startsWith("data:")) {
          if (frameHasData) {
            if (frameData.length < FAILURE_BODY_LIMIT) frameData += "\n";
            else frameTruncated = true;
          }
          frameHasData = true;
          appendData(line.slice(5));
          if (overflow) frameTruncated = true;
        } else if (line.startsWith("event:")) {
          frameEvent = line.slice(6).trim().slice(0, 256);
        }
      };
      const endLine = () => {
        const overflow = lineOverflow, line = lineChunks.length ? lineChunks.join("") : "";
        lineChunks = []; lineLength = 0; lineOverflow = false;
        consumeLine(line, overflow);
      };
      const appendLinePiece = (piece: string) => {
        if (!piece || lineOverflow) return;
        const remaining = FAILURE_BODY_LIMIT + 512 - lineLength;
        if (piece.length > remaining) {
          if (remaining > 0) { lineChunks.push(piece.slice(0, remaining)); lineLength += remaining; }
          lineOverflow = true;
        } else {
          const last = lineChunks.at(-1);
          if (last !== undefined && last.length + piece.length <= 1024) lineChunks[lineChunks.length - 1] = last + piece;
          else lineChunks.push(piece);
          lineLength += piece.length;
        }
      };
      const feed = (text: string) => {
        let start = 0;
        for (;;) {
          const newline = text.indexOf("\n", start);
          if (newline < 0) break;
          appendLinePiece(text.slice(start, newline));
          endLine();
          start = newline + 1;
        }
        if (start < text.length) appendLinePiece(text.slice(start));
      };
      const feedDecoded = (text: string) => {
        if (!text) return;
        if (pendingCR) {
          pendingCR = false;
          if (text.startsWith("\n")) text = text.slice(1);
          endLine();
        }
        if (text.endsWith("\r")) { pendingCR = true; text = text.slice(0, -1); }
        if (text) feed(text.replace(/\r\n?/g, "\n"));
      };
      const inspectChunk = (text: string) => {
        if (!text) return;
        pushRecent(text);
        feedDecoded(text);
      };
      const flush = () => {
        const tail = decoder.decode();
        inspectChunk(tail);
        if (pendingCR) { pendingCR = false; endLine(); }
        if (lineChunks.length || lineLength || lineOverflow) endLine();
        if (frameData || frameEvent || frameTruncated) finishFrame();
      };
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const part = await reader.read();
            if (part.done) {
              flush();
              if (!recorded && !successful) void record(recentText(), "incomplete");
              controller.close();
              return;
            }
            inspectChunk(decoder.decode(part.value, { stream: true }));
            controller.enqueue(part.value);
          } catch (error) {
            if (!recorded && !successful) void record(recentText(), "incomplete", failureMessage(error));
            controller.error(error);
          }
        },
        async cancel(reason) {
          if (!recorded && !successful) void record(recentText(), "incomplete", reason === undefined || reason === null ? undefined : failureMessage(reason) || String(reason));
          await reader.cancel(reason);
        },
      });
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    const nativeScopes = new Map<NativeCapability, CapabilityScope>();
    const capabilities = capabilityStores.get(provider)!;
    const trackedFetch = (url: string | URL, init: RequestInit, {
      timeoutMs = 0, onProgress, upstreamPolicy = policy, inference, nativeMethod,
    }: {
      timeoutMs?: number;
      onProgress?: Progress;
      upstreamPolicy?: StatefulPolicy | NonNullable<Route["target"]>;
      inference?: JsonObject;
      nativeMethod?: NativeCapability;
    } = {}) => {
      // URL/key fallback candidates share this stage's request-level deadline.
      requestSignal.throwIfAborted();
      requestTimeout.progress();
      if (upstreamPolicy === policy && !rotatedSessionId && affinity?.binding?.upstreamSessionId)
        upstreamSessionId = affinity.binding.upstreamSessionId;
      const styled = upstreamPolicy.useCodexHeaders && inference !== undefined;
      let fetchInit: UpstreamInit = init;
      if (upstreamPolicy.http1Only === true) {
        fetchInit = { ...fetchInit, protocol: "http1.1" };
      }
      if (upstreamPolicy.rejectUnauthorized === false) {
        fetchInit = { ...fetchInit, tls: { ...fetchInit?.tls, rejectUnauthorized: false } };
      }
      const failureProvider = upstreamPolicy === policy ? provider : upstreamPolicy.id ?? provider;
      let httpClient = httpClients.get(upstreamPolicy);
      if (!httpClient) {
        httpClient = createCodexFetch(upstreamPolicy, fetchImpl);
        httpClients.set(upstreamPolicy, httpClient);
      }
      const httpFetch = httpClient.fetch;
      const attempt = async (target: string | URL, outgoing: RequestInit, send: TransportFetch = httpFetch) => {
        if (styled && send !== httpFetch) {
          const attemptHeaders = new Headers(outgoing.headers);
          attemptHeaders.set("openai-beta", "responses_websockets=2026-02-06");
          attemptHeaders.set("x-responsesapi-include-timing-metrics", "true");
          outgoing = { ...outgoing, headers: attemptHeaders };
        }
        if (styled && globalThis.Bun && send === httpFetch && !upstreamPolicy.useCodexTls) {
          // The host strips Accept-Encoding and Bun adds Connection: keep-alive by default.
          const requestHeaders = new Headers(outgoing.headers);
          requestHeaders.set("accept-encoding", "zstd,gzip");
          outgoing = { ...outgoing, headers: requestHeaders, keepalive: false };
        }
        const attemptInfo = failureAttempt(failureProvider, outgoing.method ?? "GET", String(target), outgoing.headers,
          outgoing.body, incomingAccountId);
        try {
          const trace = failureTrace.getStore();
          trace?.attempt(String(target), outgoing);
          const response = await fetchProgress(send, target, outgoing, requestTimeout, timeoutMs, onProgress);
          if (trace) trace.upstream = { headers: response.headers, status: response.status };
          if (!response.ok) {
            const contentType = response.headers.get("content-type") ?? "";
            const body = contentType.includes("text/event-stream") ? "" : await readBodyPrefix(response.clone().body, FAILURE_BODY_LIMIT);
            await reportFailure(failureProvider,
              { ...attemptInfo, status: response.status, contentType: contentType || undefined,
                responseHeaders: response.headers, responseBody: body },
              "http_error", response.statusText || `HTTP ${response.status}`);
          } else if (response.headers.get("content-type")?.includes("text/event-stream")) {
            return trackResponse(failureProvider, attemptInfo, response, incomingAccountId);
          }
          return response;
        } catch (error) {
          if (error instanceof WebSocketUnavailableError) {
            if (!error.silent) await reportFailure(failureProvider, attemptInfo, "WEBSOCKET_UNAVAILABLE", error.message, incomingAccountId);
          } else await reportFailure(failureProvider, attemptInfo,
            failureCode(error), failureMessage(error) || (error instanceof Error ? error.message : String(error)), incomingAccountId);
          throw error;
        }
      };
      const upstreamId = upstreamPolicy === policy ? provider : upstreamPolicy.id!;
      const upstream = upstreams.get(upstreamId);
      const report = upstreamPolicy === policy ? onUpstreamAttribution : undefined;
      // With `enableWebSocket`, every Responses `POST …/responses` of that
      // upstream (inference, native compaction, summaries) goes over its
      // WebSocket inside the same key/URL fallback loop. Other routes
      // (`/responses/compact`, conversations, retrieval, models) stay on HTTP,
      // and a handshake failure sends the same attempt over HTTP.
      const webSocket = upstreamWebSockets?.get(upstreamId);
      const wsAttempt = webSocket && protocolOf(upstreamPolicy) === "responses"
        && (fetchInit.method ?? "POST") === "POST" && new URL(String(url)).pathname.endsWith("/responses")
        ? async (target: string | URL, outgoing: RequestInit) => {
          try {
            return await attempt(target, outgoing, (input, init) => webSocket.fetch(input as URL, init as UpstreamInit));
          } catch (error) {
            if (!(error instanceof WebSocketUnavailableError)) throw error;
            return attempt(target, outgoing);
          }
        }
        : undefined;
      const send = wsAttempt ?? attempt;
      const nativeAttempt = nativeMethod ? async (target: string | URL, outgoing: RequestInit) => {
        nativeScopes.delete(nativeMethod);
        const scope = capabilities.scope(nativeMethod, target, outgoing.headers, JSON.parse(outgoing.body as string).model);
        if (await capabilities.isUnsupported(scope)) throw new CapabilityUnavailableError("上游已标记为不支持此原生压缩方式");
        const response = await send(target, outgoing);
        if (response.ok) nativeScopes.set(nativeMethod, scope);
        else {
          let detail: { code?: string; message?: string } | undefined;
          try { detail = (await response.clone().json())?.error; } catch {}
          if (unsupportedCapability(nativeMethod, { ...detail, status: response.status })) await capabilities.markUnsupported(scope);
        }
        return response;
      } : send;
      return upstream ? upstream.fetch(url, fetchInit, nativeAttempt, upstreamPolicy === policy ? affinity : undefined, report)
        : nativeAttempt(url, fetchInit);
    };
    let progress: ProgressPrefix | undefined;
    const openStream = () => stream(new Response(null, { headers: { "content-type": "text/event-stream" } }));
    async function compact(original: JsonObject, run: CompactionRun) {
      const pulse = original.stream ? async () => {
        progress ??= progressPrefix(protocol, original, openStream());
        client.prefix = progress;
        await progress.progress();
      } : undefined;
      const options: CompactionCallbacks = {
        signal, summarySameProvider: !context.target, willRotate,
        async onNativeUnsupported(method) {
          const scope = nativeScopes.get(method);
          if (scope) await capabilities.markUnsupported(scope);
        },
        async onFailure(method, durationMs, error) {
          if (method === "compaction_trigger" || method === "/responses/compact") {
            const scope = nativeScopes.get(method);
            if (scope && unsupportedCapability(method, error as { code?: string; message?: string })) await capabilities.markUnsupported(scope);
          }
          if (method === "summary" && rotated && !context.target) rotateUpstreamSession();
          if (error instanceof CapabilityUnavailableError) return;
          diagnostic?.({ event: "compaction_attempt_failed", method, durationMs, ...failureDetails(error, signal) });
        },
      };
      try {
        const result = await withKeepalive(controller, signal, pulse, (onProgress) => run(onProgress, options));
        // Start inference on a clean session after the handoff model read the old history.
        if (result && policy.sessionRotationFormat === "newSession" && !context.target && willRotate(0)) {
          rotateUpstreamSession();
        }
        return result;
      } catch (error) {
        diagnostic?.({ event: "compaction_failed", ...failureDetails(error, signal) });
        throw error;
      }
    }
    function inferencePrefix(original: JsonObject, compacted: CompactedBody | null, count: number) {
      const kind = policy.compactionNotice ? compacted?.[COMPACTION_KIND] : undefined;
      const rotation = rotated && policy.sessionRotationNotice === true;
      return prefixes(progress, kind || rotation ? compactionNotice(protocol, original, kind, count, rotation) : null);
    }
    async function startNotice(original: JsonObject, notice: StreamPrefix | null | undefined) {
      if (!notice || !original.stream) return;
      const output = progress?.output ?? openStream();
      client.prefix = progress ?? notice;
      await notice.start(output);
      return output;
    }
    async function rejectInference(response: Response, noticeOutput?: StreamOutput) {
      diagnostic?.({ event: "inference_rejected", status: response.status });
      if (noticeOutput && !response.headers.get("content-type")?.includes("text/event-stream")) await requireUpstreamSuccess(response);
      return copyBody(response, noticeOutput ?? stream(response));
    }
    function prepareInference(body: JsonObject, url?: string) {
      const outgoing = url ? { headers, payload: body } : mappedRequest(headers, body, upstreamSessionId);
      if (!url) outgoing.headers.set("content-type", "application/json");
      const payload = outgoing.payload!;
      const wire = policy.enableImageReadTool ? rewriteImageReadTool(payload, protocol) : payload;
      const send = () => trackedFetch(url ?? upstreamURL, {
        method: "POST", headers: outgoing.headers, body: JSON.stringify(wire), redirect: "error", signal: requestSignal,
      }, { inference: wire });
      return { wire, send };
    }
    async function upstream(method: string, url: URL, payload?: JsonObject, ownSignal = requestSignal,
      sessionId = upstreamSessionId, timeoutMs = 0, onProgress?: Progress, nativeMethod?: NativeCapability) {
      const outgoing = mappedRequest(headers, payload, sessionId);
      if (outgoing.payload && method === "POST" && url.href === upstreamURL.href)
        outgoing.payload = localIR(outgoing.payload, outgoing.headers, null);
      if (outgoing.payload !== undefined) outgoing.headers.set("content-type", "application/json");
      return trackedFetch(url, { method, headers: outgoing.headers, body: outgoing.payload === undefined ? undefined : JSON.stringify(outgoing.payload), redirect: "error", signal: ownSignal }, { timeoutMs, onProgress, nativeMethod,
        inference: method === "POST" && url.href === upstreamURL.href ? outgoing.payload ?? undefined : undefined });
    }
    async function json(method: string, url: URL, payload?: JsonObject, ownSignal?: AbortSignal, sessionId = upstreamSessionId) {
      const response = await upstream(method, url, payload, ownSignal, sessionId);
      if (!response.ok) { await response.body?.cancel(); throw new HTTPError(502, "upstream_state_unavailable", "Unable to read or create upstream session state"); }
      return readJSON(response.body);
    }
    if (imageRoute) {
      // Keep multipart edits byte-exact and replayable across upstream attempts.
      headers.delete("x-openai-actor-authorization");
      const response = await trackedFetch(req.url, { method: "POST", headers, body: await readBytes(req.body, BODY_LIMIT),
        redirect: "error", signal: requestSignal });
      return copyBody(response, stream(response));
    }
    if (route === "alpha/search") {
      if (req.method !== "POST") throw new HTTPError(405, "method_not_allowed", "Native alpha search only supports POST");
      // This actor token authenticates to the gateway, not the upstream.
      headers.delete("x-openai-actor-authorization");
      const raw = await readText(req.body);
      failureTrace.getStore()?.captureInput(raw);
      // Search has its own request/response envelope (including encrypted
      // output). Never interpret it as Responses inference or compact it.
      let body: JsonObject;
      try { body = JSON.parse(raw); } catch { throw new HTTPError(400, "invalid_json", "Invalid alpha search JSON request"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new HTTPError(400, "invalid_request", "Expected an alpha search request object");
      const originalSearch = body;
      if (policy.stripSubagent) body = localIR(body, headers, null, "auxiliary");
      const sessionKey = requestLimit !== undefined || affinityEnabled ? clientSessionKey(headers, body) : null;
      let cleaned = false;
      if (Array.isArray(body.input) && body.input.some((item: JsonObject) => item?.role === "assistant")) {
        const input = nonEmptyMessages(inputItems(body.input));
        cleaned = input.length !== body.input.length || input.some((item, index) => item !== body.input[index]);
        body.input = input;
      }
      const forward = async () => {
        if (sessionKey) await loadAffinity("session:" + sessionKey);
        const record = sessionKey ? await store.get(namespace, "session", sessionKey) : null;
        const sessionId = rotationState(record, requestLimit).upstreamSessionId;
        const mapped = mappedRequest(headers, body, sessionId);
        const response = await trackedFetch(req.url, { method: "POST", headers: mapped.headers,
          body: body !== originalSearch || sessionId || cleaned ? JSON.stringify(mapped.payload) : raw, redirect: "error", signal: requestSignal });
        await copyBody(response, stream(response));
      };
      // Follow an already committed routing ID, but do not rotate or spend an
      // inference request. Serialize only when this client has a stable ID.
      if (sessionKey) await locks.run(namespace + ":session:" + sessionKey, signal, forward);
      else await forward();
      return;
    }
    if (!compressionEnabled && requestLimit === undefined && !(req.method === "POST" && route === endpoint)) {
      // Management routes can pass through unchanged when neither control is
      // enabled, unless a durable conversation alias still needs translating.
      let existingAlias = false;
      let affinityRoute = affinityEnabled && req.method === "POST" && route === "conversations";
      if (protocol === "responses") {
        const segment = /^conversations\/([^/]+)/.exec(route)?.[1];
        let id = segment ? decodeURIComponent(segment) : undefined;
        if (route === "responses" && req.method === "POST") {
          try { const body = await readJSON(req.clone().body); id = typeof body.conversation === "string" ? body.conversation : body.conversation?.id; } catch {}
        }
        if (id) {
          existingAlias = !!(await store.get(namespace, "conversation", id));
          if (affinityEnabled) affinityRoute ||= !!(await store.get(namespace, "affinity", "conversation:" + id));
        }
        const responseId = /^responses\/([^/]+)/.exec(route)?.[1];
        if (affinityEnabled && responseId) affinityRoute ||= !!(await store.get(namespace, "response", decodeURIComponent(responseId)))?.affinityId;
      }
      const historyWrite = req.method === "POST" && req.body && (route.startsWith("responses/") || route.startsWith("conversations"));
      if (!existingAlias && !affinityRoute && !historyWrite) {
        const response = await trackedFetch(req.url, { method: req.method, headers,
          body: req.body ? await readText(req.body) : undefined, signal: requestSignal, redirect: "error" });
        await copyBody(response, stream(response)); return;
      }
    }
    async function summaryPost(payload: SummaryPayload, sessionId?: string, cacheKey?: string, onProgress?: Progress,
      onCounted?: () => Promise<void> | void) {
      const config = policy.summary;
      const { target } = context;
      const summaryProtocol = target?.protocol ?? protocol;
      const model = config?.useCurrentModel ? payload.model : target?.model ?? context.models[payload.model]?.id ?? payload.model;
      const limits = [compactionTimeout, target?.timeoutMs ?? 0].filter((value) => value > 0);
      const summaryTimeout = limits.length ? Math.min(...limits) : 0;
      if (payload.native && target) throw Object.assign(new Error("Encrypted history requires the original summary provider"), { code: "unsupported_summary_content" });
      const { native, ...summaryPayload } = payload;
      const messages = native ? payload.messages : summaryMessages(payload.messages, protocol, summaryProtocol);
      let body;
      if (summaryProtocol === "responses") body = { model, input: messages, stream: true, store: false,
        max_output_tokens: payload.max_tokens, ...(native ? { tools: payload.tools } : {}),
        ...(!target ? { prompt_cache_key: sessionId ?? cacheKey } : {}) };
      else if (summaryProtocol === "chat") body = { ...summaryPayload, messages, model };
      else body = { model, system: messages[0].content,
        messages: messages.slice(1), max_tokens: payload.max_tokens, stream: false, ...(native ? { tools: payload.tools } : {}) };
      let response;
      if (target) {
        const summaryHeaders = new Headers(headers);
        for (const name of ["session-id", "session_id", "x-session-id", "thread-id", "thread_id", "conversation-id", "conversation_id", "x-conversation-id", "x-openai-actor-authorization"])
          summaryHeaders.delete(name);
        for (const [name, value] of Object.entries(target.headers)) summaryHeaders.set(name, value);
        body = localIR(body, summaryHeaders, target);
        const authenticatedHeaders = accountHeaders(summaryHeaders, target.key, summaryProtocol);
        authenticatedHeaders.set("content-type", "application/json");
        response = await requireUpstreamSuccess(await trackedFetch(target.url, { method: "POST", headers: authenticatedHeaders,
          body: JSON.stringify(body), signal: requestSignal, redirect: "error" }, { timeoutMs: summaryTimeout, onProgress, upstreamPolicy: target, inference: body }));
      } else {
        rotateIfExhausted();
        response = await requireUpstreamSuccess(await upstream("POST", upstreamURL, body, requestSignal, upstreamSessionId, summaryTimeout, onProgress));
        await onCounted?.();
      }
      const data = summaryProtocol === "responses" ? await readNativeResponse(response.body) : await readJSON(response.body);
      if (data.error) throw Object.assign(new Error(data.error.message ?? "Upstream summary failed"), { code: data.error.code ?? data.error.type ?? "summary_error" });
      if (summaryProtocol === "chat") return data;
      const content: JsonObject[] = summaryProtocol === "anthropic" ? data.content
        : (data.output ?? []).filter((x: JsonObject) => x.type === "message").flatMap((x: JsonObject) => x.content ?? []);
      const text = (content ?? []).filter((x) => x.type === (summaryProtocol === "anthropic" ? "text" : "output_text")).map((x) => x.text).join("");
      const completed = summaryProtocol === "anthropic" ? ["end_turn", "stop_sequence"].includes(data.stop_reason) : data.status === "completed";
      return { choices: [{ finish_reason: completed ? "stop" : "length", message: { content: text } }] };
    }

    if (protocol !== "responses") {
      if (/^models(?:\/.*)?$/.test(route) && req.method === "GET") {
        const target = new URL(upstreamURL); target.pathname = basePath + route; target.search = path.search;
        const response = await upstream("GET", target);
        await copyBody(response, stream(response)); return;
      }
      if (req.method !== "POST" || route !== endpoint) throw new HTTPError(405, "method_not_allowed", "Only POST is supported for message inference");
      let original = await readJSON(req.body);
      if (!original || !Array.isArray(original.messages) || original.messages.some((x: unknown) => !x || typeof x !== "object" || Array.isArray(x))) throw new HTTPError(400, "invalid_input", "Expected a messages array");
      if (!projected) original = localIR(original, headers, null, "turn");
      original.messages = nonEmptyMessages(original.messages);
      if (original.previous_response_id || original.conversation || original.background) throw new HTTPError(400, "unsupported_session_reference", "Non-Responses upstreams require full messages, without Responses session references");
      const sessionKey = clientSessionKey(headers, original);
      await runSerialized(sessionKey ? namespace + ":session:" + sessionKey : undefined, async () => {
        await loadAffinity(sessionKey ? "session:" + sessionKey : "request:" + randomUUID(), !!sessionKey);
        const session = sessionKey ? await store.get(namespace, "session", sessionKey) : null;
        ({ requests: upstreamCalls, upstreamSessionId, requestLimit: currentRequestLimit } = rotationState(session, requestLimit));
        resetGenerationCounters = () => { upstreamCalls = 0; currentRequestLimit = pickRequestLimit(requestLimit, randomIntImpl); };
        persistUpstreamRotation = sessionKey ? async () => {
          await store.put(namespace, "session", sessionKey, { upstreamSessionId, requests: upstreamCalls, ...rotationLimitField(), rotationVersion: ROTATION_VERSION });
        } : undefined;
        const cache = compressionEnabled && (!affinityEnabled || sessionKey)
          ? historyCache(store, namespace, sessionKey, original, original.messages, protocol, policy, affinityScope(context.scope)) : null;
        const replay = await cache?.replay(affinity?.binding?.key);
        let body: JsonObject = { ...original, messages: replay?.input ?? original.messages }, compacted: CompactedBody | null = null;
        const compressionRequired = shouldCompact(body.messages, !!replay?.replayed);
        diagnostic?.({ event: "planning", stream: original.stream === true,
          maxMessages: policy.maxMessages, matchedPrefix: cache ? replay?.count ?? 0 : undefined,
          incoming: original.messages.length, effective: body.messages.length,
          compressionRequired });
        rotateIfExhausted();
        if (compressionRequired) {
          compacted = await compact(original, (onProgress, options) => compactMessages(body, protocol, policy, {
            ...options, summaryPost: (payload) => summaryPost(payload, upstreamSessionId, undefined, onProgress, countUpstreamCall),
          }));
        }
        if (compacted) {
          body = compacted;
          diagnostic?.({ event: "compaction_completed", method: compacted[COMPACTION_KIND], count: body.messages.length });
        }
        // A completed compaction is reusable even if the following inference
        // fails or its stream is interrupted. Session counters remain tentative.
        if (compacted) await cache?.save(compacted[REUSABLE_INPUT] ?? body.messages, affinity?.binding?.key);
        rotateIfExhausted();
        const extra = !compacted && rotationInput(original.messages, !!replay?.replayed);
        if (extra) body.messages = appendUserInput(body.messages, extra, protocol, policy.maxMessages);
        const notice = inferencePrefix(original, compacted, body.messages.length);
        const noticeOutput = await startNotice(original, notice);
        const outgoingPayload = withContextWindowPrompt(body, protocol, policy);
        const response = await prepareInference(outgoingPayload).send();
        if (!response.ok) return rejectInference(response, noticeOutput);
        let committed = false;
        const commit = async () => {
          if (committed) return;
          if (sessionKey) await store.put(namespace, "session", sessionKey, { upstreamSessionId, requests: upstreamCalls + 1, ...rotationLimitField(), rotationVersion: ROTATION_VERSION });
          diagnostic?.({ event: "inference_completed", status: response.status });
          committed = true;
        };
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          client.prefix = null;
          try { await relayMessageSSE(response, noticeOutput ? notice!.writer(noticeOutput) : stream(response), protocol, commit, original.n ?? 1, () => onUpstreamAttribution?.("", "failed")); }
          catch (error) { diagnostic?.({ event: "inference_stream_failed", ...failureDetails(error, signal) }); throw error; }
        } else {
          const text = await readText(response.body, BODY_LIMIT);
          let reply;
          try { reply = JSON.parse(text); } catch {}
          if (noticeOutput && reply?.error) throw upstreamError(response.status, reply.error);
          if (response.ok && replyFailed(protocol, response.headers.get("content-type"), text)) {
            onUpstreamAttribution?.("", "failed");
            await reportFailure(provider, responseFailure(failureAttempt(provider, "POST", upstreamURL.href, headers, outgoingPayload, incomingAccountId), response, text),
              "http_error_envelope", "上游返回错误响应", incomingAccountId);
          }
          const terminal = protocol === "chat" ? Array.isArray(reply?.choices) && reply.choices.length >= (original.n ?? 1) && reply.choices.every((c: JsonObject) => c?.message && c.finish_reason)
            : reply?.type === "message" && Array.isArray(reply.content) && reply.stop_reason;
          if (!reply?.error && terminal) await commit();
          if (noticeOutput) { await noticeOutput.write(new TextEncoder().encode(text)); await noticeOutput.close(); }
          else if (notice && !reply?.error && terminal) deliver(jsonReply(response, notice.reply(reply)));
          else deliver(new Response(text, { status: response.status, headers: headersFrom(response.headers) }));
        }
      });
      return;
    }
    const conversationsURL = new URL("conversations", upstreamURL);
    const conversationURL = (id: string) => new URL(conversationsURL.toString() + "/" + encodeURIComponent(id));

    async function listConversation(id: string) {
      const items: JsonObject[] = []; let after: string | undefined, totalChars = 0;
      for (let page = 0; page < 1000; page++) {
        const url = new URL(conversationURL(id).toString() + "/items");
        url.searchParams.set("order", "asc"); url.searchParams.set("limit", "100");
        if (after) url.searchParams.set("after", after);
        const response = await upstream("GET", url);
        if (!response.ok) { await response.body?.cancel(); throw new HTTPError(502, "upstream_state_unavailable", "Unable to read or create upstream session state"); }
        const text = await readText(response.body, BODY_LIMIT);
        totalChars += text.length;
        if (totalChars > CONVERSATION_BYTE_LIMIT) throw new HTTPError(502, "upstream_state_too_large", "Upstream conversation exceeds the size limit");
        let result: JsonObject;
        try { result = JSON.parse(text); } catch { throw new HTTPError(502, "invalid_json", "Invalid JSON response"); }
        if (!Array.isArray(result.data)) throw new HTTPError(502, "invalid_upstream_state", "Invalid upstream conversation items");
        if (items.length + result.data.length > CONVERSATION_ITEM_LIMIT) throw new HTTPError(502, "upstream_state_too_large", "Upstream conversation exceeds the item limit");
        items.push(...result.data);
        if (!result.has_more) return items;
        const next = result.last_id ?? result.data.at(-1)?.id;
        if (!next || next === after) break;
        after = next;
      }
      throw new HTTPError(502, "invalid_upstream_state", "Conversation pagination did not finish");
    }

    if (route !== "responses" || req.method !== "POST") {
      // Management calls use the same durable alias as inference calls.
      const segments = route.split("/"), kind = segments[0], id = segments[1] && decodeURIComponent(segments[1]);
      const lockKey = id ? namespace + ":" + (kind === "conversations" ? id : "response:" + id) : undefined;
      await runSerialized(lockKey, async () => {
        let target = new URL(route, upstreamURL);
        if (kind === "conversations") await loadAffinity(id ? "conversation:" + id : "request:" + randomUUID(), !!id);
        if (kind === "conversations" && id) {
          const alias = await store.get<Conversation>(namespace, "conversation", id);
          if (alias) {
            target = new URL("conversations/" + encodeURIComponent(alias.upstreamId) + (segments.length > 2 ? "/" + segments.slice(2).join("/") : ""), upstreamURL);
            upstreamSessionId = rotationState(alias, requestLimit).upstreamSessionId;
            if (req.method === "DELETE" && segments[2] === "items" && segments[3]) {
              const records = alias.pending?.upstreamId === alias.upstreamId ? [alias, alias.pending] : [alias];
              if (records.some((r) => Object.keys(r.inputEdits ?? {}).some((key) => !key.startsWith("id:")))) {
                const items = await listConversation(alias.upstreamId);
                for (const record of records) restoreConversationInput(items, record);
                await store.put(namespace, "conversation", id, alias);
              }
            }
          }
        }
        const record = kind === "responses" && id ? await store.get(namespace, "response", id) : null;
        if (record?.affinityId) await loadAffinity(record.affinityId);
        if (record?.localReply && req.method === "GET" && segments.length === 2) {
          deliver(Response.json(clientReply(record.localReply, record.original))); return;
        }
        if (record?.upstreamResponseId) target = new URL("responses/" + encodeURIComponent(record.upstreamResponseId) + (segments.length > 2 ? "/" + segments.slice(2).join("/") : ""), upstreamURL);
        if (record) upstreamSessionId = rotationState(record, requestLimit).upstreamSessionId;
        target.search = path.search;
        let payload = req.body && ["POST", "PATCH"].includes(req.method) ? await readJSON(req.body) : undefined;
        if (payload && kind === "responses" && Array.isArray(payload.input))
          payload.input = nonEmptyMessages(inputItems(payload.input));
        if (payload && kind === "conversations" && Array.isArray(payload.items)) payload.items = nonEmptyMessages(payload.items);
        if (payload && kind === "responses" && policy.stripSubagent) payload = localIR(payload, headers, null, "auxiliary");
        const response = await upstream(req.method, target, payload);
        if (!response.ok) { await copyBody(response, stream(response)); return; }
        if (kind === "responses" && id && req.method === "GET" && segments.length === 2) {
          let reply = await readJSON(response.body);
          if (record?.noticeItems || record?.noticeItem) reply = { ...reply, id, output: [...(record.noticeItems ?? [record.noticeItem]), ...(reply.output ?? [])] };
          deliver(jsonReply(response, record ? clientReply(reply, record.original) : reply));
        } else if (affinityEnabled && kind === "conversations" && !id && req.method === "POST") {
          const reply = await readJSON(response.body);
          if (typeof reply.id === "string" && affinity?.binding) await store.put(namespace, "affinity", "conversation:" + reply.id, affinity.binding);
          deliver(jsonReply(response, reply));
        } else if (kind === "conversations" && id && segments.length === 2 && req.method !== "DELETE") {
          const reply = await readJSON(response.body); reply.id = id;
          deliver(jsonReply(response, reply));
        } else await copyBody(response, stream(response));
      });
      return;
    }

    let original = await readJSON(req.body);
    if (!original || typeof original !== "object" || Array.isArray(original)) throw new HTTPError(400, "invalid_request", "Expected a Responses request object");
    if (original.background === true) throw new HTTPError(400, "background_not_supported", "Server session transport requires foreground Responses requests");
    if (original.previous_response_id && original.conversation) throw new HTTPError(400, "invalid_request", "previous_response_id and conversation cannot be combined");
    const conversationId = typeof original.conversation === "string" ? original.conversation : original.conversation?.id;
    if (original.conversation && (typeof conversationId !== "string" || !conversationId)) throw new HTTPError(400, "invalid_conversation", "conversation must name an existing conversation ID");
    if (!projected) original = localIR(original, headers, null, "turn");
    const previous = original.previous_response_id;
    const sessionKey = clientSessionKey(headers, original);
    const key = conversationId ? namespace + ":" + conversationId
      : sessionKey ? namespace + ":session:" + sessionKey
        : previous ? namespace + ":response:" + previous : undefined;
    if (!compressionEnabled && requestLimit === undefined && !affinityEnabled) {
      const knownAlias = conversationId
        ? await store.get(namespace, "conversation", conversationId)
        : previous ? await store.get(namespace, "response", previous)
          : sessionKey ? await store.get(namespace, "session", sessionKey) : null;
      if (!knownAlias) {
        const outgoing = { ...original, input: nonEmptyMessages(inputItems(original.input)) };
        diagnostic?.({ event: "passthrough", stream: original.stream === true, count: outgoing.input.length });
        const response = await prepareInference(outgoing, req.url).send();
        if (!response.ok) {
          diagnostic?.({ event: "inference_rejected", status: response.status });
          await copyBody(response, stream(response));
          return;
        }
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          let failed = false;
          await relaySSE(response, stream(response), { input: [], stream: true }, () => {}, () => {}, () => {
            failed = true;
            onUpstreamAttribution?.("", "failed");
          });
          diagnostic?.({ event: failed ? "inference_rejected" : "inference_completed", status: response.status });
          return;
        }
        const text = await readText(response.body, BODY_LIMIT);
        const failed = replyFailed(protocol, response.headers.get("content-type"), text);
        diagnostic?.({ event: failed ? "inference_rejected" : "inference_completed", status: response.status });
        if (failed) {
          onUpstreamAttribution?.("", "failed");
          await reportFailure(provider, responseFailure(failureAttempt(provider, req.method, req.url, headers, outgoing, incomingAccountId), response, text),
            "http_error_envelope", "上游返回错误响应", incomingAccountId);
        }
        await copyBody(new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers }), stream(response));
        return;
      }
    }
    await runSerialized(key, async () => {
      const priorAffinity = previous ? (await store.get(namespace, "response", previous))?.affinityId : undefined;
      await loadAffinity(conversationId ? "conversation:" + conversationId : priorAffinity
        ?? (sessionKey ? "session:" + sessionKey : "request:" + randomUUID()), !!(conversationId || priorAffinity || sessionKey));
      const incoming = nonEmptyMessages(inputItems(original.input));
      let base: JsonObject[] = [], alias: Conversation, historyComplete = true, localPrevious = false;
      let referencedLength = 0;
      resetGenerationCounters = () => { upstreamCalls = 0; currentRequestLimit = pickRequestLimit(requestLimit, randomIntImpl); };
      if (conversationId) {
        alias = await store.get<Conversation>(namespace, "conversation", conversationId) ?? { upstreamId: conversationId, requests: 0 };
        if (alias.pending) {
          if (!alias.pending.id) throw new HTTPError(409, "ambiguous_conversation_request", "A prior conversation request has an uncertain outcome; reconcile the upstream request before resuming this conversation");
          const pendingState = rotationState(alias.pending, requestLimit);
          const aliasState = rotationState(alias, requestLimit);
          const recovered = await json("GET", new URL(upstreamURL.toString() + "/" + encodeURIComponent(alias.pending.id)), undefined, undefined, pendingState.upstreamSessionId);
          if (!TERMINAL_STATUS.has(recovered.status)) throw new HTTPError(409, "response_not_finished", "Prior conversation response has not completed");
          const recoveredRequests = pendingState.requests;
          await store.put(namespace, "response", recovered.id, {
            history: [...alias.pending.history, ...recovered.output], historyComplete: alias.pending.historyComplete, affinityId: alias.pending.affinityId,
            upstreamLength: (alias.pending.upstreamLength ?? alias.pending.history.length) + recovered.output.length,
            requests: ["completed", "incomplete"].includes(recovered.status) ? recoveredRequests : aliasState.requests,
            status: recovered.status, original: alias.pending.original,
            upstreamSessionId: pendingState.upstreamSessionId, ...rotationLimitField(pendingState.requestLimit), rotationVersion: ROTATION_VERSION,
          });
          const succeeded = ["completed", "incomplete"].includes(recovered.status);
          alias = { upstreamId: succeeded ? (alias.pending.upstreamId ?? alias.upstreamId) : alias.upstreamId, requests: succeeded ? recoveredRequests : aliasState.requests,
            inputEdits: succeeded ? alias.pending.inputEdits : alias.inputEdits,
            upstreamSessionId: succeeded ? pendingState.upstreamSessionId : aliasState.upstreamSessionId,
            ...rotationLimitField(succeeded ? pendingState.requestLimit : aliasState.requestLimit), rotationVersion: ROTATION_VERSION };
          await store.put(namespace, "conversation", conversationId, alias);
        }
        ({ requests: upstreamCalls, upstreamSessionId, requestLimit: currentRequestLimit } = rotationState(alias, requestLimit));
        if (compressionEnabled || (onRotation && willRotate(0))) {
          const items = await listConversation(alias.upstreamId);
          referencedLength = items.length;
          base = restoreConversationInput(items, alias);
        } else historyComplete = false;
      } else if (previous) {
        let record = await store.get(namespace, "response", previous);
        if (!record && compressionEnabled) throw new HTTPError(409, "unknown_response_chain", "Response chain is not tracked by this provider; start it through this provider or restore its state directory");
        if (!record) {
          const session = sessionKey ? await store.get(namespace, "session", sessionKey) : null;
          record = { ...rotationState(session, requestLimit), rotationVersion: ROTATION_VERSION, history: [], historyComplete: false, status: "completed" };
        }
        historyComplete = record.historyComplete !== false;
        if (compressionEnabled && !historyComplete) throw new HTTPError(409, "unknown_response_chain", "Response history is incomplete; replay full history to enable compaction safely");
        upstreamSessionId = rotationState(record, requestLimit).upstreamSessionId;
        if (!TERMINAL_STATUS.has(record.status)) {
          let recovered = await json("GET", new URL(upstreamURL.toString() + "/" + encodeURIComponent(record.upstreamResponseId ?? previous)));
          if (!TERMINAL_STATUS.has(recovered.status) || !Array.isArray(recovered.output)) throw new HTTPError(409, "response_not_finished", "Previous response has not completed");
          if (record.noticeItems || record.noticeItem) recovered = { ...recovered, id: previous, output: [...(record.noticeItems ?? [record.noticeItem]), ...recovered.output] };
          record = { ...record, history: [...record.history, ...nonEmptyMessages(recovered.output)], status: recovered.status,
            upstreamLength: (record.upstreamLength ?? record.history.length) + recovered.output.length,
            ...(record.noticeItems || record.noticeItem ? { localReply: recovered } : {}),
            requests: ["completed", "incomplete"].includes(recovered.status) ? record.requests : record.failedRequests ?? record.previousRequests ?? 0 };
          await store.put(namespace, "response", previous, record);
          if (sessionKey && record.sessionKey === sessionKey && ["completed", "incomplete"].includes(recovered.status)) {
            const current = storedRotationState(await store.get(namespace, "session", sessionKey), requestLimit);
            const recState = rotationState(record, requestLimit);
            // Publish recovered success only if this session has not already
            // advanced independently since the interrupted request began.
            if (current.requests === record.previousRequests && current.upstreamSessionId === record.previousUpstreamSessionId)
              await store.put(namespace, "session", sessionKey, { requests: record.requests,
                upstreamSessionId: recState.upstreamSessionId, ...rotationLimitField(recState.requestLimit), rotationVersion: ROTATION_VERSION });
          }
        }
        base = record.history;
        ({ requests: upstreamCalls, upstreamSessionId, requestLimit: currentRequestLimit } = rotationState(record, requestLimit));
        localPrevious = !!record.localReply;
        if (!localPrevious) referencedLength = record.upstreamLength ?? base.length;
      } else if (sessionKey) {
        const session = await store.get(namespace, "session", sessionKey);
        ({ upstreamSessionId, requests: upstreamCalls, requestLimit: currentRequestLimit } = rotationState(session, requestLimit));
      }
      // A stable client session owns one counter even when it branches from an
      // older response. Snapshots still retain their original retrieval route.
      if (previous && sessionKey) {
        const session = await store.get(namespace, "session", sessionKey);
        if (session) ({ upstreamSessionId, requests: upstreamCalls, requestLimit: currentRequestLimit } = rotationState(session, requestLimit));
      }
      ensureRequestLimit();
      persistedRequests = upstreamCalls;
      persistedUpstreamSessionId = upstreamSessionId;
      persistedRequestLimit = currentRequestLimit;
      persistUpstreamRotation = conversationId
        ? async () => {
          await store.put(namespace, "conversation", conversationId, { ...alias, requests: upstreamCalls, upstreamSessionId, ...rotationLimitField(), rotationVersion: ROTATION_VERSION });
          persistedRequests = upstreamCalls;
          persistedUpstreamSessionId = upstreamSessionId;
          persistedRequestLimit = currentRequestLimit;
        }
        : sessionKey ? async () => {
          await store.put(namespace, "session", sessionKey, { upstreamSessionId, requests: upstreamCalls, ...rotationLimitField(), rotationVersion: ROTATION_VERSION });
          persistedRequests = upstreamCalls;
          persistedUpstreamSessionId = upstreamSessionId;
          persistedRequestLimit = currentRequestLimit;
        } : undefined;
      let targetConversationId = conversationId ? alias!.upstreamId : undefined;
      let body = structuredClone(original);
      body.input = incoming;
      const historyInput = nonEmptyMessages([...base, ...incoming]);
      let full: JsonObject = { ...body, input: historyInput };
      delete full.previous_response_id; delete full.conversation;
      if (localPrevious) { body.input = full.input; delete body.previous_response_id; }
      const cache = compressionEnabled && !previous && !conversationId && (!affinityEnabled || sessionKey)
        ? historyCache(store, namespace, sessionKey, original, incoming, protocol, policy, affinityScope(context.scope)) : null;
      const replay = await cache?.replay(affinity?.binding?.key);
      if (replay) body.input = full.input = replay.input;
      const compressionRequired = shouldCompact(full.input, !!replay?.replayed);
      diagnostic?.({ event: "planning", stream: original.stream === true,
        chain: conversationId ? "会话续接" : previous ? "响应续接" : "完整历史",
        maxMessages: policy.maxMessages, matchedPrefix: cache ? replay?.count ?? 0 : undefined,
        incoming: incoming.length, effective: full.input.length,
        compressionRequired });
      rotateIfExhausted();
      let compacted = null;
      if (compressionRequired) {
        compacted = await compact(original, (onProgress, options) => compactSession(full, policy, {
          ...options, protectedItems: conversationId ? incoming.length : 0,
          nativePost: async (payload) => {
            rotateIfExhausted();
            const response = await requireUpstreamSuccess(await upstream("POST", upstreamURL, payload, requestSignal,
              upstreamSessionId, compactionTimeout, onProgress, "compaction_trigger"));
            await countUpstreamCall();
            return readNativeResponse(response.body);
          },
          compactPost: async (payload) => {
            rotateIfExhausted();
            const response = await requireUpstreamSuccess(await upstream("POST", new URL(upstreamURL.toString() + "/compact"), payload,
              requestSignal, upstreamSessionId, compactionTimeout, onProgress, "/responses/compact"));
            await countUpstreamCall();
            return readJSON(response.body);
          },
          summaryPost: (payload) => summaryPost(payload, upstreamSessionId, full.prompt_cache_key, onProgress, countUpstreamCall),
          // A foreign summarizer needs the original history in place of a cached native item.
          ...(replay && context.target && (!policy.compactionMode || Array.isArray(policy.compactionMode) || full.input.some((item: JsonObject) => item.type === "compaction"))
            ? { fallbackBody: { ...full, input: incoming } } : {}),
        }));
        if (compacted) diagnostic?.({ event: "compaction_completed", method: compacted[COMPACTION_KIND], count: compacted.input.length });
      }
      // The server also counts earlier automatic messages omitted from reusable history.
      const rebuild = !!compacted || (compressOnRotation && rotated && !!(previous || conversationId))
        || (referencedLength > 0 && policy.maxMessages !== undefined && referencedLength + incoming.length > policy.maxMessages);
      if (rebuild) {
        full = compacted ?? full;
        if (conversationId) {
          const extra = full.input.length - (compacted?.[REUSABLE_INPUT] ?? full.input).length;
          const split = full.input.length - (compacted?.[COMPACTED_CURRENT_INPUT] ? 1 : incoming.length + extra);
          if (split < 0) throw new Error("compaction changed the current input item count");
          const retained = full.input.slice(0, split);
          const created = await json("POST", conversationsURL, { items: retained.slice(0, 20) });
          if (typeof created.id !== "string" || !created.id) throw new HTTPError(502, "invalid_upstream_state", "Upstream did not create a conversation");
          for (let offset = 20; offset < retained.length; offset += 20)
            await json("POST", new URL(conversationURL(created.id).toString() + "/items"), { items: retained.slice(offset, offset + 20) });
          targetConversationId = created.id;
          body.conversation = created.id;
          body.input = full.input.slice(split);
          referencedLength = split;
        } else {
          body.input = full.input;
          delete body.previous_response_id;
          referencedLength = 0;
        }
      } else if (conversationId) body.conversation = alias!.upstreamId;

      const savedInput = compacted?.[REUSABLE_INPUT] ?? full.input;
      if (compacted) await cache?.save(savedInput, affinity?.binding?.key);
      rotateIfExhausted();
      const notice = inferencePrefix(original, compacted, full.input.length);
      const noticeOutput = await startNotice(original, notice);

      const extra = !compacted && historyComplete && rotationInput(historyInput, !!replay?.replayed);
      const originalInput = compacted ? savedInput : body.input;
      if (extra) body.input = appendUserInput(body.input, extra, protocol, policy.maxMessages === undefined ? undefined : policy.maxMessages - referencedLength);
      const sentInput = compacted?.input ?? body.input;
      const outgoingPayload = withContextWindowPrompt(body, protocol, policy);
      const inference = prepareInference(outgoingPayload);
      const upstreamLength = referencedLength + inference.wire.input.length;
      let inputEdits = conversationId && !rebuild ? alias!.inputEdits : undefined;
      if (conversationId && historyComplete && sentInput !== originalInput) {
        const index = inference.wire.input.findLastIndex((item: JsonObject) => item.role === "user");
        const user = inference.wire.input[index];
        let original = originalInput.at(sentInput.length - 1);
        if (user !== sentInput.at(-1)) {
          // The images now live in tool results. Remove only the automatic text from the edited user turn.
          const restored = { ...user, content: user.content.slice(0, -1) };
          original = emptyMessage(restored) ? undefined : restored;
        }
        inputEdits = { ...inputEdits, [referencedLength + index]: { digest: inputDigest(user), original } };
      }
      const pending = { history: savedInput, historyComplete, requests: upstreamCalls + 1, previousRequests: persistedRequests, affinityId,
        inputEdits, upstreamLength,
        failedRequests: upstreamCalls,
        sessionKey, previousUpstreamSessionId: persistedUpstreamSessionId,
        original: { previous_response_id: previous, conversation: conversationId }, upstreamId: targetConversationId, upstreamSessionId, ...rotationLimitField(), rotationVersion: ROTATION_VERSION };
      if (conversationId) {
        // Keep the old alias until inference succeeds. In pack/summary mode,
        // part of the compacted history can be embedded in the new input; an
        // unused shadow is not yet a complete replacement for the old one.
        alias = { ...alias!, pending };
        await store.put(namespace, "conversation", conversationId, alias);
      }
      const response = await inference.send();
      if (response.ok) {
        pending.upstreamSessionId = upstreamSessionId;
        pending.requests = upstreamCalls + 1;
        pending.failedRequests = upstreamCalls;
        if (Array.isArray(requestLimit) && currentRequestLimit !== undefined) pending.requestLimit = currentRequestLimit;
        if (conversationId) await store.put(namespace, "conversation", conversationId, alias!);
      }
      if (!response.ok) {
        // A gateway may return 5xx/408 AFTER inference ran. In particular,
        // Bun's HTTP server can represent a destroyed connection as a 502.
        // Keep the pending journal unless the upstream explicitly rejected
        // the request, so retrying cannot silently execute it twice.
        if (conversationId && response.status < 500 && response.status !== 408)
          await store.put(namespace, "conversation", conversationId, { upstreamId: alias!.upstreamId, inputEdits: alias!.inputEdits,
            requests: pending.previousRequests, upstreamSessionId: pending.previousUpstreamSessionId, ...rotationLimitField(persistedRequestLimit), rotationVersion: ROTATION_VERSION });
        return rejectInference(response, noticeOutput);
      }
      let committed = false;
      let observedId: string | undefined;
      async function observe(reply: JsonObject) {
        if (reply.id === observedId || committed) return;
        observedId = reply.id;
        if (original.store !== false || conversationId) await persistAffinity();
        if (original.store !== false || conversationId) await store.put(namespace, "response", reply.id, { ...pending, status: "in_progress" });
        if (notice && (original.store !== false || conversationId)) await store.put(namespace, "response", notice.id, {
          ...pending, status: "in_progress", upstreamResponseId: reply.id, noticeItems: notice.reply({ output: [] }).output,
        });
        if (conversationId) {
          alias.pending!.id = reply.id;
          await store.put(namespace, "conversation", conversationId, alias);
        }
      }
      async function commit(reply: JsonObject) {
        if (committed) return;
        // Missing fields only prevent durable bookkeeping; never reject the upstream reply.
        if (typeof reply?.id !== "string" || !Array.isArray(reply.output) || !TERMINAL_STATUS.has(reply.status)) return;
        if (original.store !== false || conversationId) {
          await persistAffinity();
          await store.put(namespace, "response", reply.id, {
            history: [...savedInput, ...reply.output], historyComplete, affinityId, requests: ["completed", "incomplete"].includes(reply.status) ? upstreamCalls + 1 : pending.failedRequests, status: reply.status,
            upstreamLength: upstreamLength + reply.output.length,
            original: { previous_response_id: previous, conversation: conversationId },
            upstreamSessionId, ...rotationLimitField(), rotationVersion: ROTATION_VERSION,
          });
          if (notice) {
            const localReply = notice.reply(reply);
            await store.put(namespace, "response", notice.id, {
              history: [...savedInput, ...nonEmptyMessages(localReply.output)], historyComplete, affinityId,
              requests: ["completed", "incomplete"].includes(reply.status) ? upstreamCalls + 1 : pending.failedRequests, status: reply.status,
              original: { previous_response_id: previous, conversation: conversationId }, localReply,
              upstreamResponseId: reply.id, upstreamSessionId, ...rotationLimitField(), rotationVersion: ROTATION_VERSION,
            });
          }
        }
        if (conversationId) {
          const succeeded = ["completed", "incomplete"].includes(reply.status);
          await store.put(namespace, "conversation", conversationId, { upstreamId: succeeded ? targetConversationId : alias.upstreamId,
            inputEdits: succeeded ? inputEdits : alias.inputEdits,
            requests: succeeded ? upstreamCalls + 1 : pending.previousRequests,
            upstreamSessionId: succeeded ? upstreamSessionId : pending.previousUpstreamSessionId,
            ...rotationLimitField(succeeded ? currentRequestLimit : persistedRequestLimit), rotationVersion: ROTATION_VERSION });
        }
        if (!conversationId && sessionKey && ["completed", "incomplete"].includes(reply.status)) {
          await store.put(namespace, "session", sessionKey, { upstreamSessionId, requests: upstreamCalls + 1, ...rotationLimitField(), rotationVersion: ROTATION_VERSION });
        }
        diagnostic?.({ event: "inference_completed", status: reply.status, output: reply.output });
        committed = true;
      }
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        client.prefix = null;
        try { await relaySSE(response, noticeOutput ? notice!.writer(noticeOutput) : stream(response), original, commit, observe, () => onUpstreamAttribution?.("", "failed")); }
        catch (error) { diagnostic?.({ event: "inference_stream_failed", ...failureDetails(error, signal) }); throw error; }
      }
      else {
        const text = await readText(response.body, BODY_LIMIT);
        let reply;
        try { reply = JSON.parse(text); } catch {}
        if (noticeOutput && reply?.error) throw upstreamError(response.status, reply.error);
        if (response.ok && replyFailed(protocol, response.headers.get("content-type"), text)) {
          onUpstreamAttribution?.("", "failed");
          await reportFailure(provider, responseFailure(failureAttempt(provider, "POST", upstreamURL.href, headers, outgoingPayload, incomingAccountId), response, text),
            "http_error_envelope", "上游返回错误响应", incomingAccountId);
        }
        await commit(reply);
        if (noticeOutput) { await noticeOutput.write(new TextEncoder().encode(text)); await noticeOutput.close(); }
        else if (reply && typeof reply === "object" && !reply.error && (original.previous_response_id || original.conversation || (notice && Array.isArray(reply.output))))
          deliver(jsonReply(response, clientReply(notice && Array.isArray(reply.output) ? notice.reply(reply) : reply, original)));
        else deliver(new Response(text, { status: response.status, headers: headersFrom(response.headers) }));
      }
    });
  }

  const active = new Set<Promise<unknown>>();
  return {
    store,
    fetch(provider, input, init, onUpstreamAttribution) {
      const req = new Request(input, init), controller = new AbortController();
      const context = configured.get(provider)!;
      const { policy } = context, protocol = protocolOf(policy);
      const requestTimeout = idleTimeout([req.signal, controller.signal], policy.stateful.timeoutMs ?? 120000);
      const diagnostic = policy.diagnostics ? createDiagnosticLog(provider, protocol) : undefined;
      const { promise: response, resolve } = Promise.withResolvers<Response>();
      const client: Client = { deliver: resolve };
      const incomingAccountId = failureAccountId?.(provider, req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? undefined);
      const task = handle(req, provider, context, client, controller, requestTimeout, diagnostic, onUpstreamAttribution, incomingAccountId).catch((error) => {
        const { output, prefix } = client;
        if (!(error instanceof CompactionError)) diagnostic?.({ event: "request_failed", ...failureDetails(error, requestTimeout.signal) });
        if (output && (!prefix || requestTimeout.signal.aborted)) return output.abort(error).catch(() => {});
        const detail = errorBody(error, req, policy, context.target?.key, upstreams);
        if (output) return writeStreamError(protocol, prefix, output, detail).catch(() => output.abort(error).catch(() => {}));
        // Exhausted compaction is not a transient inference failure. Magpie retries 5xx.
        const status = error instanceof CompactionError ? 422 : error instanceof HTTPError ? error.status : 502;
        client.deliver(Response.json({ error: detail }, { status }));
      }).finally(() => { requestTimeout.close(); active.delete(task); });
      active.add(task);
      return response;
    },
    async close() {
      await Promise.allSettled([...active]);
      await Promise.all([...httpClients.values()].map(client => client.close()));
      await store.close();
    },
  };
}
