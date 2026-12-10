import { randomUUID } from "node:crypto";
import { policies, within } from "./core.js";
import { compactSession, CompactionError, FORCED_COMPACTION, COMPACTION_KIND } from "./session-compaction.js";
import { compactMessages } from "./message-compaction.js";
import { summaryMessages } from "./summary-input.js";
import { compactionNotice } from "./compaction-notice.js";
import { PROTOCOLS, protocolOf, accountHeaders, providerSettings, validateSummary, resolveSummaryProvider } from "./provider-config.js";
import { parseNativeResponse } from "./native.js";
import { historyPrefixKeys } from "./history-cache.js";
import { clientSessionKey, mappedRequest } from "./session-identity.js";
import { SessionStore, SessionLocks, hash } from "./session-store.js";
import { diagnosticLog, describeItems } from "./diagnostics.js";
import { createUpstreamFallback } from "./upstream-fallback.js";

const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "accept-encoding", "upgrade", "proxy-authorization", "proxy-authenticate", "trailer", "te"]);
const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled"]);
const TERMINAL_STATUS = new Set(["completed", "incomplete", "failed", "cancelled"]);
const ROTATION_VERSION = 1;
const CONTEXT_WINDOW_PROMPT = "当前对话的自动压缩窗口为 {n} 条消息（工具调用和结果也计数）。超过窗口后，历史消息会被自动压缩。请节约上下文，减少工具调用轮次，尽量批量调用工具。";

// Only upstream progress renews these deadlines; downstream writes never do.
function idleTimeout(signals, timeoutMs) {
  const controller = new AbortController(), signal = AbortSignal.any([...signals, controller.signal]);
  let timer;
  const close = () => { clearTimeout(timer); signal.removeEventListener("abort", close); };
  const progress = () => {
    clearTimeout(timer);
    if (timeoutMs && !signal.aborted) {
      timer = setTimeout(() => controller.abort(new DOMException("Upstream response timed out", "TimeoutError")), timeoutMs);
      timer.unref?.();
    }
  };
  signal.addEventListener("abort", close, { once: true });
  progress();
  return { signal, progress, close };
}

function abortable(promise, signal) {
  if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(signal.reason); }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function fetchProgress(fetchImpl, url, init, requestTimeout, timeoutMs = 0, onProgress) {
  const deadline = idleTimeout([init.signal], timeoutMs);
  let response;
  try {
    deadline.signal.throwIfAborted();
    response = await abortable(Promise.resolve(fetchImpl(url, { ...init, signal: deadline.signal })).then((value) => {
      if (deadline.signal.aborted) { void value.body?.cancel().catch(() => {}); deadline.signal.throwIfAborted(); }
      return value;
    }), deadline.signal);
  } catch (error) { deadline.close(); throw error; }
  if (!response.body) { deadline.close(); return response; }
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let ended = false, onAbort, eventStream, tail = "";
  const close = () => {
    ended = true; deadline.close(); deadline.signal.removeEventListener("abort", onAbort);
  };
  const progress = async () => {
    requestTimeout.progress(); deadline.progress();
    if (onProgress) await abortable(Promise.resolve(onProgress()), deadline.signal);
  };
  const body = new ReadableStream({
    start(sink) {
      onAbort = () => {
        if (ended) return;
        close(); sink.error(deadline.signal.reason);
        void reader.cancel(deadline.signal.reason).catch(() => {});
      };
      deadline.signal.addEventListener("abort", onAbort, { once: true });
      if (deadline.signal.aborted) onAbort();
    },
    async pull(sink) {
      try {
        const part = await reader.read();
        if (ended) return;
        if (part.done) { close(); sink.close(); return; }
        if (part.value.byteLength) {
          const text = decoder.decode(part.value, { stream: true });
          // Native compaction can return SSE even with a JSON Content-Type.
          if (eventStream === undefined && text.trimStart()) eventStream = response.headers.get("content-type")?.includes("text/event-stream")
            || /^(?:[deir:]|\uFEFF)/.test(text.trimStart());
          if (eventStream) {
            const pending = tail + text;
            const boundaries = pending.match(/\r?\n\r?\n/g);
            if (boundaries) {
              requestTimeout.progress(); deadline.progress();
              for (let i = 0; i < boundaries.length; i++) if (onProgress) await abortable(Promise.resolve(onProgress()), deadline.signal);
              const last = /(?:[\s\S]*\r?\n\r?\n)([\s\S]*)$/.exec(pending);
              tail = (last?.[1] ?? "").slice(-3);
            } else tail = pending.slice(-3);
          } else await progress();
        }
        if (!ended) sink.enqueue(part.value);
      } catch (error) {
        if (!ended) { close(); sink.error(error); void reader.cancel(error).catch(() => {}); }
      }
    },
    cancel(reason) { close(); return reader.cancel(reason); },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// A single empty item/block spans all internal progress, then prefixes inference.
// Like a compaction notice, its synthetic response ID is a durable local alias.
function progressPrefix(protocol, body, output) {
  const id = `resp_autocompact_${randomUUID()}`, created = Math.floor(Date.now() / 1000);
  const item = { id: `msg_${randomUUID()}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "", annotations: [] }] };
  const chunk = { id: id.replace("resp_", "chatcmpl_"), object: "chat.completion.chunk", created, model: body.model };
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  let sequence = 0, started = false, inputUsage;
  const event = (type, value) => `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
  const responseEvent = (type, value) => event(type, { type, ...value, sequence_number: sequence++ });
  const write = (text) => output.write(encoder.encode(text));
  const reply = (value) => protocol === "responses" ? { ...value, id, output: [item, ...(value.output ?? [])] }
    : protocol === "chat" ? { ...value, id: chunk.id } : { ...value, id: item.id, content: [{ type: "text", text: "" }, ...value.content] };
  async function progress() {
    let prefix = "";
    if (!started) {
      started = true;
      if (protocol === "responses") {
        const initial = { id, object: "response", created_at: created, status: "in_progress", model: body.model, output: [], usage: null,
          previous_response_id: body.previous_response_id ?? null,
          conversation: body.conversation ? { id: typeof body.conversation === "string" ? body.conversation : body.conversation.id } : null };
        prefix = responseEvent("response.created", { response: initial }) + responseEvent("response.in_progress", { response: initial })
          + responseEvent("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } })
          + responseEvent("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] });
      } else if (protocol === "anthropic") prefix = event("message_start", { type: "message_start", message: { id: item.id, type: "message", role: "assistant",
        model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
          + event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    }
    const delta = protocol === "responses" ? responseEvent("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "" })
      : protocol === "chat" ? event(null, { ...chunk, choices: Array.from({ length: body.n ?? 1 }, (_, index) => ({ index, delta: { role: "assistant", content: "" }, finish_reason: null })) })
        : event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "" } });
    await write(prefix + delta);
  }
  async function start() {
    if (protocol === "responses") await write(responseEvent("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: "" })
      + responseEvent("response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] })
      + responseEvent("response.output_item.done", { output_index: 0, item }));
    else if (protocol === "anthropic") await write(event("content_block_stop", { type: "content_block_stop", index: 0 }));
  }
  function writer() {
    return {
      async write(bytes) {
        let result = "";
        for (const raw of decoder.decode(bytes).split(/(?<=\n)\r?\n/)) {
          if (!raw) continue;
          const lines = raw.split(/\r?\n/), data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
          if (!data || data === "[DONE]") { result += raw + "\n"; continue; }
          let value;
          try { value = JSON.parse(data); } catch { result += raw + "\n"; continue; }
          if (!value || typeof value !== "object" || value.error || ["error", "response.failed", "response.cancelled"].includes(value.type)) { result += raw + "\n"; continue; }
          if (protocol === "responses") {
            if (["response.created", "response.in_progress"].includes(value.type)) continue;
            if (typeof value.response_id === "string") value.response_id = id;
            if (typeof value.output_index === "number") value.output_index++;
            if (Array.isArray(value.response?.output)) value.response = reply(value.response);
            value.sequence_number = sequence++;
          } else if (protocol === "chat") value.id = chunk.id;
          else {
            if (value.type === "message_start") { inputUsage = value.message?.usage; continue; }
            if (typeof value.index === "number") value.index++;
            if (value.type === "message_delta" && inputUsage) value.usage = { ...inputUsage, ...value.usage };
          }
          let emitted = false;
          result += lines.flatMap((line) => {
            if (!line.startsWith("data:")) return [line];
            if (emitted) return [];
            emitted = true; return ["data: " + JSON.stringify(value)];
          }).join("\n") + "\n";
        }
        if (result) await write(result);
      },
      close: () => output.close(),
    };
  }
  return { id, output, reply, progress, start, writer };
}

function prefixes(progress, notice) {
  if (!progress) return notice;
  if (!notice) return progress;
  return { id: progress.id, reply: (value) => progress.reply(notice.reply(value)),
    async start(output) { await progress.start(); await notice.start(progress.writer(output)); },
    writer: (output) => notice.writer(progress.writer(output)) };
}

function storedRotationState(record, limit) {
  if (record?.rotationVersion !== ROTATION_VERSION) return { requests: 0, upstreamSessionId: undefined };
  return { requests: record.requests ?? 0, upstreamSessionId: limit === undefined ? undefined : record.upstreamSessionId };
}

class HTTPError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

function headersFrom(source) {
  return new Headers([...new Headers(source)].filter(([key]) => !HOP.has(key.toLowerCase())));
}

function jsonReply(upstream, value) {
  const headers = headersFrom(upstream.headers);
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(value), { status: upstream.status, headers });
}

async function readText(body, limit = 16 * 1024 * 1024) {
  const chunks = []; let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw new HTTPError(413, "body_too_large", "Response body exceeds the configured limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJSON(body) {
  const text = await readText(body);
  try { return JSON.parse(text); }
  catch { throw new HTTPError(502, "invalid_json", "Invalid JSON response"); }
}

async function requireCompactionSuccess(response) {
  if (response.ok) return response;
  let detail;
  try { detail = (await readJSON(response.body))?.error; } catch {}
  throw Object.assign(new Error(typeof detail?.message === "string" ? detail.message : `Upstream returned HTTP ${response.status}`), {
    code: typeof detail?.code === "string" ? detail.code : typeof detail?.type === "string" ? detail.type : "upstream_http_error",
    status: response.status,
  });
}

function compactionErrorBody(error, req, policy, summaryCredential, upstreams) {
  const values = [req.headers.get("authorization"), req.headers.get("api-key"), req.headers.get("x-api-key"),
    policy?.stateful?.apiKeyEnv && process.env[policy.stateful.apiKeyEnv], summaryCredential].filter(Boolean);
  for (const value of [...values]) if (/^Bearer\s+/i.test(value)) values.push(value.replace(/^Bearer\s+/i, ""));
  const clean = (text) => [...upstreams.values()].reduce((result, upstream) => upstream.redact(result),
    values.reduce((result, value) => result.split(value).join("[REDACTED]"), String(text)))
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]").replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]").slice(0, 1500);
  const attempts = error.attempts.map((attempt) => ({ ...attempt, code: clean(attempt.code), message: clean(attempt.message) }));
  return { type: "magpie_autocompact_error", code: "compaction_failed",
    message: "All configured compaction methods failed: " + attempts.map((a) => `${a.method}${a.status ? ` (HTTP ${a.status})` : ""}: ${a.message}`).join("; "), attempts };
}

function inputItems(input) {
  if (input === undefined || input === null) return [];
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input) || input.some((x) => !x || typeof x !== "object" || Array.isArray(x))) throw new HTTPError(400, "invalid_input", "input must be a string or an array of items");
  return input;
}

function emptyMessage(item) {
  if (typeof item.role !== "string" || (item.type !== undefined && item.type !== "message")) return false;
  if (typeof item.content === "string") return !item.content.trim();
  if (!Array.isArray(item.content)) return false;
  return item.content.every((part) => part && typeof part === "object"
    && ["text", "input_text", "output_text"].includes(part.type) && typeof part.text === "string" && !part.text.trim());
}

function nonEmptyMessages(items) {
  return items.filter((item) => !emptyMessage(item));
}

function withContextWindowPrompt(body, protocol, policy) {
  const configured = policy.contextWindowPrompt;
  if (!policy.maxMessages || configured === undefined || configured === false) return body;
  const prompt = (configured === true ? CONTEXT_WINDOW_PROMPT : configured).replaceAll("{n}", policy.maxMessages);
  const append = (content) => Array.isArray(content) ? [...content, { type: "text", text: prompt }]
    : content ? `${content}\n\n${prompt}` : prompt;
  if (protocol !== "chat") {
    const key = protocol === "responses" ? "instructions" : "system";
    return { ...body, [key]: append(body[key]) };
  }
  const messages = body.messages.slice();
  const index = messages.findIndex((message) => message.role === "system");
  if (index < 0) messages.unshift({ role: "system", content: prompt });
  else messages[index] = { ...messages[index], content: append(messages[index].content) };
  return { ...body, messages };
}

function clientReply(reply, original) {
  const result = { ...reply };
  if (original.previous_response_id) result.previous_response_id = original.previous_response_id;
  if (original.conversation) {
    const id = typeof original.conversation === "string" ? original.conversation : original.conversation.id;
    result.conversation = typeof result.conversation === "string" ? id : { ...(result.conversation ?? {}), id };
  }
  return result;
}

// Fetch-native streaming: publishing headers does not release the session
// transaction. It lasts until the stream finishes or the reader cancels it.
function outputStream(upstream, deliver, controller, signal) {
  const channel = new TransformStream(), reader = channel.readable.getReader();
  let finished = false, onAbort;
  const cleanup = () => { finished = true; signal.removeEventListener("abort", onAbort); };
  const body = new ReadableStream({
    start(sink) {
      onAbort = () => {
        if (finished) return;
        cleanup(); sink.error(signal.reason);
        void reader.cancel(signal.reason).catch(() => {});
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    },
    async pull(sink) {
      try {
        const part = await reader.read();
        if (finished) return;
        if (part.done) { cleanup(); sink.close(); } else sink.enqueue(part.value);
      } catch (error) { if (!finished) { cleanup(); sink.error(error); } }
    },
    cancel(reason) { cleanup(); controller.abort(reason); return reader.cancel(reason); },
  });
  deliver(new Response(body, { status: upstream.status, headers: headersFrom(upstream.headers) }));
  return channel.writable.getWriter();
}

async function copyBody(upstream, output) {
  if (upstream.body) for await (const chunk of upstream.body) await output.write(chunk);
  await output.close();
}

async function relaySSE(upstream, output, original, commit, observe) {
  const encoder = new TextEncoder();
  const write = (text) => output.write(encoder.encode(text));
  const decoder = new TextDecoder(); let buffer = "", terminal = false;
  async function frame(raw) {
    const parts = raw.split(/\r?\n/);
    const lines = parts.filter((x) => x.startsWith("data:")).map((x) => x.slice(5).replace(/^ /, ""));
    if (!lines.length || lines.join("\n") === "[DONE]") { await write(raw); return; }
    let event;
    try { event = JSON.parse(lines.join("\n")); } catch { await write(raw); return; }
    if (event?.response && typeof event.response === "object") {
      if (!terminal && typeof event.response.id === "string") await observe(event.response);
      if (TERMINAL.has(event.type)) { await commit(event.response); terminal = true; }
      if (!original.previous_response_id && !original.conversation) { await write(raw); return; }
      event.response = clientReply(event.response, original);
      // Retain event/id/retry/comment fields and their order. JSON data may
      // span several SSE lines; replace only that data payload.
      let emitted = false;
      const rewritten = parts.flatMap((line) => {
        if (!line.startsWith("data:")) return [line];
        if (emitted) return [];
        emitted = true; return ["data: " + JSON.stringify(event)];
      }).join(raw.includes("\r\n") ? "\r\n" : "\n");
      await write(rewritten);
    } else await write(raw);
  }
  for await (const chunk of upstream.body) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 16 * 1024 * 1024) throw new Error("SSE event too large");
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const end = boundary.index + boundary[0].length;
      await frame(buffer.slice(0, end)); buffer = buffer.slice(end);
    }
  }
  buffer += decoder.decode();
  if (buffer) await frame(buffer);
  await output.close();
}

async function relayMessageSSE(response, output, protocol, commit, choices = 1) {
  const decoder = new TextDecoder(), encoder = new TextEncoder(), finished = new Set();
  let buffer = "", terminal = false, stopReason;
  async function frame(raw) {
    const data = raw.split(/\r?\n/).filter((s) => s.startsWith("data:")).map((s) => s.slice(5).trimStart()).join("\n");
    if (data && data !== "[DONE]") {
      let event;
      try { event = JSON.parse(data); } catch { await output.write(encoder.encode(raw)); return; }
      if (!event || typeof event !== "object" || event.error || event.type === "error") { await output.write(encoder.encode(raw)); return; }
      if (protocol === "chat" && Array.isArray(event.choices)) for (const choice of event.choices) {
        if (typeof choice?.finish_reason === "string" && choice.finish_reason) finished.add(choice.index);
      }
      if (protocol === "anthropic") {
        if (event.type === "message_delta") stopReason = event.delta?.stop_reason ?? stopReason;
        if (event.type === "message_stop" && stopReason && !terminal) { await commit(); terminal = true; }
      }
    }
    if (protocol === "chat" && data === "[DONE]" && finished.size >= choices && !terminal) { await commit(); terminal = true; }
    await output.write(encoder.encode(raw));
  }
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    if (buffer.length > 16 * 1024 * 1024) throw new Error("SSE event too large");
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const end = boundary.index + boundary[0].length;
      await frame(buffer.slice(0, end)); buffer = buffer.slice(end);
    }
  }
  buffer += decoder.decode();
  if (buffer) await frame(buffer);
  await output.close();
}

export async function createSessionTransport(options, { stateDir, fetchImpl = fetch, summaryProviders = {}, upstreams } = {}) {
  upstreams ??= new Map(Object.entries(summaryProviders).filter(([, config]) => config.enabled !== false)
    .map(([id, config]) => [id, createUpstreamFallback(config, id)]));
  if (!stateDir) throw new Error("stateDir is required for durable server sessions");
  const configured = new Map(policies(options).filter(([, p]) => p.stateful?.enabled === true));
  const summaryContexts = new Map();
  for (const [id, p] of configured) {
    validateSummary(p.summary);
    const target = resolveSummaryProvider(p.summary, id, summaryProviders);
    const local = Object.hasOwn(summaryProviders, id) ? providerSettings(summaryProviders[id], id) : null;
    // Keep credentials only in memory; cache scope contains a digest alone.
    summaryContexts.set(id, { target, models: local?.models ?? {},
      scope: target || local ? hash(JSON.stringify(target && upstreams.get(target.id)?.identityScope
        ? [target, upstreams.get(target.id).identityScope] : target ?? { models: local.models })) : null });
    const url = new URL(p.stateful.url);
    const protocol = protocolOf(p), endpoint = PROTOCOLS[protocol].path;
    if (p.enableAlphaSearch === true && protocol !== "responses") throw new Error("enableAlphaSearch requires a Responses upstream");
    if (p.enableWebSocket === true && protocol !== "responses") throw new Error("enableWebSocket requires a Responses upstream");
    if (p.enableSearch === true && !["responses", "anthropic"].includes(protocol)) throw new Error("enableSearch requires a Responses or Anthropic upstream");
    if (p.rejectUnauthorized !== undefined && typeof p.rejectUnauthorized !== "boolean") throw new Error("rejectUnauthorized must be a boolean");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.pathname.endsWith("/" + endpoint)) throw new Error(`stateful.url must be a direct /${endpoint} HTTP(S) endpoint`);
    if (p.stateful.maxRequests !== undefined && (!Number.isSafeInteger(p.stateful.maxRequests) || p.stateful.maxRequests < 1)) throw new Error("stateful.maxRequests must be an integer >= 1");
    if (p.stateful.timeoutMs !== undefined && (!Number.isSafeInteger(p.stateful.timeoutMs) || (p.stateful.timeoutMs !== 0 && p.stateful.timeoutMs < 100))) throw new Error("stateful.timeoutMs must be 0 or an integer >= 100");
  }
  if (!configured.size) throw new Error("no providers have stateful.enabled=true");
  const store = new SessionStore(stateDir), locks = new SessionLocks(stateDir);
  await store.start();

  async function handle(req, provider, deliver, controller, setOutput, requestTimeout) {
    const policy = configured.get(provider);
    if (!policy) throw new HTTPError(404, "not_found", "Provider is not enabled for server sessions");
    const protocol = protocolOf(policy), endpoint = PROTOCOLS[protocol].path;
    const upstreamURL = new URL(policy.stateful.url), path = new URL(req.url);
    const basePath = upstreamURL.pathname.slice(0, -endpoint.length);
    if (path.origin !== upstreamURL.origin || !path.pathname.startsWith(basePath)) throw new HTTPError(400, "invalid_endpoint", "Request must target the configured upstream");
    const route = path.pathname.slice(basePath.length);
    const searchEnabled = policy.enableAlphaSearch === true || policy.enableSearch === true;
    if (protocol === "responses" && !/^(responses(?:\/.*)?|conversations(?:\/.*)?|models(?:\/.*)?)$/.test(route)
      && !(searchEnabled && route === "alpha/search")) throw new HTTPError(404, "not_found", "Unknown or disabled provider route");
    if (protocol !== "responses" && route !== endpoint && !/^models(?:\/.*)?$/.test(route)) throw new HTTPError(400, "unsupported_protocol_route", "This upstream only supports its configured message endpoint; native Responses compaction is disabled");
    let headers = headersFrom(req.headers);
    if (policy.stateful.apiKeyEnv) {
      const key = process.env[policy.stateful.apiKeyEnv];
      if (!key) throw new HTTPError(503, "missing_credential", "Configured upstream credential is unavailable");
      headers = accountHeaders(headers, key, protocol);
    }
    const stream = (response) => {
      const output = outputStream(response, deliver, controller, requestSignal);
      setOutput(output); return output;
    };
    const identityHeaders = [...new Set(["authorization", "api-key", "x-api-key", "openai-organization", "openai-project", ...(policy.stateful.identityHeaders ?? [])])];
    // Tenant identity comes from configured credentials (the entire pool when
    // fallback is enabled), never a client session name. Only digests go on disk.
    const identity = [provider, upstreamURL.toString(), identityHeaders.map((x) => [x.toLowerCase(), headers.get(x) ?? ""])];
    if (upstreams.get(provider)?.identityScope) identity.push(upstreams.get(provider).identityScope);
    const namespace = hash(JSON.stringify(identity));
    if (!identityHeaders.some((x) => headers.get(x)) && policy.stateful.allowUnauthenticated !== true) throw new HTTPError(401, "missing_credential", "Server sessions require an upstream credential");
    const signal = requestTimeout.signal;
    const requestSignal = signal;
    const requestLimit = policy.stateful.maxRequests;
    const compressionEnabled = policy.maxMessages !== undefined;
    const diagnosticId = policy.diagnostics ? randomUUID() : undefined;
    const diagnostic = (event) => diagnosticLog(stateDir, policy.diagnostics, { requestId: diagnosticId, provider, protocol, ...event });
    let upstreamSessionId, affinity, affinityId, affinityPersistent, rotatedSessionId, resetGenerationCounters;
    const affinityEnabled = upstreams.get(provider)?.affinityEnabled === true;
    const rotationState = (record, limit) => {
      const state = storedRotationState(record, limit), id = affinity?.binding?.upstreamSessionId;
      // HTTP-successful key/generation changes outlive a failed inference body.
      // Counters from the previous generation must not rotate this one again.
      return id && state.upstreamSessionId !== id ? { requests: 0, upstreamSessionId: id } : state;
    };
    async function loadAffinity(id, persistent = true) {
      if (!affinityEnabled) return;
      affinityId = id; affinityPersistent = persistent;
      affinity = { binding: persistent ? await store.get(namespace, "affinity", id) : null,
        prepare(init, candidate, keyChanged) {
          const sessionId = keyChanged ? randomUUID() : rotatedSessionId ?? affinity.binding?.upstreamSessionId ?? upstreamSessionId;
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
      await store.put(namespace, "affinity", affinityId, affinity.binding);
    }
    // Encrypted prefixes belong to the producing session/key. Anonymous
    // multi-key replays cannot safely claim that identity, so skip their cache.
    const affinityScope = (scope) => affinityEnabled ? hash(JSON.stringify([scope, affinityId])) : scope;
    const trackedFetch = (url, init, timeoutMs = 0, onProgress, upstreamPolicy = policy) => {
      if (upstreamPolicy === policy && !rotatedSessionId && affinity?.binding?.upstreamSessionId)
        upstreamSessionId = affinity.binding.upstreamSessionId;
      let fetchInit = init;
      if (upstreamPolicy.http1Only === true) {
        fetchInit = { ...fetchInit, protocol: "http1.1" };
      }
      if (upstreamPolicy.rejectUnauthorized === false) {
        fetchInit = { ...fetchInit, tls: { ...fetchInit?.tls, rejectUnauthorized: false } };
      }
      const attempt = (target, outgoing) => fetchProgress(fetchImpl, target, outgoing, requestTimeout, timeoutMs, onProgress);
      const upstream = upstreams.get(upstreamPolicy === policy ? provider : upstreamPolicy.id);
      return upstream ? upstream.fetch(url, fetchInit, attempt, upstreamPolicy === policy ? affinity : undefined) : attempt(url, fetchInit);
    };
    let progress;
    const internalProgress = (original) => original.stream ? async () => {
      progress ??= progressPrefix(protocol, original, stream(new Response(null, { headers: { "content-type": "text/event-stream" } })));
      await progress.progress();
    } : undefined;
    async function upstream(method, url, payload, ownSignal = requestSignal, sessionId = upstreamSessionId, timeoutMs = 0, onProgress) {
      const outgoing = mappedRequest(headers, payload, sessionId);
      if (outgoing.payload !== undefined) outgoing.headers.set("content-type", "application/json");
      return trackedFetch(url, { method, headers: outgoing.headers, body: outgoing.payload === undefined ? undefined : JSON.stringify(outgoing.payload), redirect: "error", signal: ownSignal }, timeoutMs, onProgress);
    }
    async function json(method, url, payload, ownSignal, sessionId = upstreamSessionId) {
      const response = await upstream(method, url, payload, ownSignal, sessionId);
      if (!response.ok) { await response.body?.cancel(); throw new HTTPError(502, "upstream_state_unavailable", "Unable to read or create upstream session state"); }
      return readJSON(response.body);
    }
    if (route === "alpha/search") {
      if (req.method !== "POST") throw new HTTPError(405, "method_not_allowed", "Native alpha search only supports POST");
      // This actor token authenticates to the gateway, not the upstream.
      headers.delete("x-openai-actor-authorization");
      const raw = await readText(req.body);
      // Search has its own request/response envelope (including encrypted
      // output). Never interpret it as Responses inference or compact it.
      let body, sessionKey;
      if (requestLimit !== undefined || affinityEnabled) {
        try { body = JSON.parse(raw); } catch { throw new HTTPError(400, "invalid_json", "Invalid alpha search JSON request"); }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new HTTPError(400, "invalid_request", "Expected an alpha search request object");
        sessionKey = clientSessionKey(headers, body);
      }
      const forward = async () => {
        if (sessionKey) await loadAffinity("session:" + sessionKey);
        const record = sessionKey ? await store.get(namespace, "session", sessionKey) : null;
        const sessionId = rotationState(record, requestLimit).upstreamSessionId;
        const mapped = mappedRequest(headers, body, sessionId);
        const response = await trackedFetch(req.url, { method: "POST", headers: mapped.headers,
          body: sessionId ? JSON.stringify(mapped.payload) : raw, redirect: "error", signal: requestSignal });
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
      if (!existingAlias && !affinityRoute) {
        const response = await trackedFetch(req.url, { method: req.method, headers,
          body: req.body ? await readText(req.body) : undefined, signal: requestSignal, redirect: "error" });
        await copyBody(response, stream(response)); return;
      }
    }
    async function summaryPost(payload, sessionId, cacheKey, onProgress) {
      const config = policy.summary;
      const context = summaryContexts.get(provider), target = context.target;
      const summaryProtocol = target?.protocol ?? protocol;
      const model = target?.model ?? context.models[payload.model]?.id ?? payload.model;
      const limits = [config?.timeoutMs ?? 25000, target?.timeoutMs ?? 0].filter((value) => value > 0);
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
        const summaryHeaders = accountHeaders(target.headers, target.key, summaryProtocol);
        summaryHeaders.set("content-type", "application/json");
        response = await requireCompactionSuccess(await trackedFetch(target.url, { method: "POST", headers: summaryHeaders,
          body: JSON.stringify(body), signal: requestSignal, redirect: "error" }, summaryTimeout, onProgress, target));
      } else response = await requireCompactionSuccess(await upstream("POST", upstreamURL, body, requestSignal, sessionId, summaryTimeout, onProgress));
      const data = summaryProtocol === "responses" ? parseNativeResponse(await readText(response.body)) : await readJSON(response.body);
      if (data.error) throw Object.assign(new Error(data.error.message ?? "Upstream summary failed"), { code: data.error.code ?? data.error.type ?? "summary_error" });
      if (summaryProtocol === "chat") return data;
      const content = summaryProtocol === "anthropic" ? data.content : (data.output ?? []).filter((x) => x.type === "message").flatMap((x) => x.content ?? []);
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
      const original = await readJSON(req.body);
      if (!original || !Array.isArray(original.messages) || original.messages.some((x) => !x || typeof x !== "object" || Array.isArray(x))) throw new HTTPError(400, "invalid_input", "Expected a messages array");
      original.messages = nonEmptyMessages(original.messages);
      const onProgress = internalProgress(original);
      if (original.previous_response_id || original.conversation || original.background) throw new HTTPError(400, "unsupported_session_reference", "Non-Responses upstreams require full messages, without Responses session references");
      const sessionKey = clientSessionKey(headers, original);
      await locks.run(namespace + ":" + (sessionKey ? "session:" + sessionKey : randomUUID()), signal, async () => {
        await loadAffinity(sessionKey ? "session:" + sessionKey : "request:" + randomUUID(), !!sessionKey);
        const session = sessionKey ? await store.get(namespace, "session", sessionKey) : null;
        let { requests } = rotationState(session, requestLimit);
        resetGenerationCounters = () => { requests = 0; };
        let body = structuredClone(original), compacted = false;
        upstreamSessionId = rotationState(session, requestLimit).upstreamSessionId;
        const replayKeys = compressionEnabled && (!affinityEnabled || sessionKey)
          ? historyPrefixKeys(original, original.messages, policy, sessionKey, affinityScope(summaryContexts.get(provider).scope)) : [];
        let matchedPrefix = 0;
        for (let i = replayKeys.length - 1; i >= 0; i--) {
          const cached = await store.get(namespace, "prefix", replayKeys[i]);
          if (!cached || (affinityEnabled && cached.affinityKey !== affinity.binding?.key)) continue;
          if (!Array.isArray(cached.input)) throw new Error("Invalid messages prefix record");
          body.messages = [...cached.input, ...original.messages.slice(i + 1)];
          matchedPrefix = i + 1;
          break;
        }
        if (policy.diagnostics) await diagnostic({ event: "planning", session: sessionKey, stream: original.stream === true,
          maxMessages: policy.maxMessages ?? null, compactionTargetRatio: policy.compactionTargetRatio ?? 0.5,
          maxRetainedRatio: policy.maxRetainedRatio ?? null, cache: { eligible: compressionEnabled, matchedPrefix },
          incoming: describeItems(original.messages), effective: describeItems(body.messages),
          compressionRequired: compressionEnabled && !within(body.messages, protocol, policy) });
        if (requestLimit !== undefined && requests >= requestLimit) { upstreamSessionId = randomUUID(); rotatedSessionId = upstreamSessionId; requests = 0; }
        if (compressionEnabled && !within(body.messages, protocol, policy)) {
          try { body = await compactMessages(body, protocol, policy, {
            summarySameProvider: !summaryContexts.get(provider).target,
            summaryPost: (payload) => summaryPost(payload, upstreamSessionId, undefined, onProgress),
          }); }
          catch (error) { await diagnostic({ event: "compaction_failed" }); throw error; }
          compacted = true;
          if (policy.diagnostics) await diagnostic({ event: "compaction_completed", method: body[COMPACTION_KIND], noticeEnabled: policy.compactionNotice === true, output: describeItems(body.messages) });
        }
        // A completed compaction is reusable even if the following inference
        // fails or its stream is interrupted. Session counters remain tentative.
        if (compacted && replayKeys.length) await store.put(namespace, "prefix", replayKeys.at(-1), { input: body.messages, affinityKey: affinity?.binding?.key });
        const notice = prefixes(progress, compacted && policy.compactionNotice ? compactionNotice(protocol, original, body[COMPACTION_KIND], body.messages.length) : null);
        const noticeOutput = progress?.output ?? (notice && original.stream ? stream(new Response(null, { headers: { "content-type": "text/event-stream" } })) : null);
        if (noticeOutput) await notice.start(noticeOutput);
        const response = await upstream("POST", upstreamURL, withContextWindowPrompt(body, protocol, policy));
        if (!response.ok) {
          await diagnostic({ event: "inference_rejected", status: response.status });
          await copyBody(response, noticeOutput ?? stream(response)); return;
        }
        let committed = false;
        const commit = async () => {
          if (committed) return;
          if (sessionKey) await store.put(namespace, "session", sessionKey, { upstreamSessionId, requests: requests + 1, rotationVersion: ROTATION_VERSION });
          await diagnostic({ event: "inference_completed" });
          committed = true;
        };
        if (response.headers.get("content-type")?.includes("text/event-stream")) {
          try { await relayMessageSSE(response, noticeOutput ? notice.writer(noticeOutput) : stream(response), protocol, commit, original.n ?? 1); }
          catch (error) { await diagnostic({ event: "inference_stream_failed" }); throw error; }
        } else {
          const text = await response.text();
          let reply;
          try { reply = JSON.parse(text); } catch {}
          const terminal = protocol === "chat" ? Array.isArray(reply?.choices) && reply.choices.length >= (original.n ?? 1) && reply.choices.every((c) => c?.message && c.finish_reason)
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
    const conversationURL = (id) => new URL(conversationsURL.toString() + "/" + encodeURIComponent(id));

    async function listConversation(id) {
      const items = []; let after;
      for (let page = 0; page < 1000; page++) {
        const url = new URL(conversationURL(id).toString() + "/items");
        url.searchParams.set("order", "asc"); url.searchParams.set("limit", "100");
        if (after) url.searchParams.set("after", after);
        const result = await json("GET", url);
        if (!Array.isArray(result.data)) throw new HTTPError(502, "invalid_upstream_state", "Invalid upstream conversation items");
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
      await locks.run(namespace + ":" + (kind === "conversations" ? id : "response:" + id), signal, async () => {
        let target = new URL(route, upstreamURL);
        if (kind === "conversations") await loadAffinity(id ? "conversation:" + id : "request:" + randomUUID(), !!id);
        if (kind === "conversations" && id) {
          const alias = await store.get(namespace, "conversation", id);
          if (alias) {
            target = new URL("conversations/" + encodeURIComponent(alias.upstreamId) + (segments.length > 2 ? "/" + segments.slice(2).join("/") : ""), upstreamURL);
            upstreamSessionId = rotationState(alias, requestLimit).upstreamSessionId;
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
        const payload = ["POST", "PATCH"].includes(req.method) ? await readJSON(req.body) : undefined;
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

    const original = await readJSON(req.body);
    if (!original || typeof original !== "object" || Array.isArray(original)) throw new HTTPError(400, "invalid_request", "Expected a Responses request object");
    if (original.background === true) throw new HTTPError(400, "background_not_supported", "Server session transport requires foreground Responses requests");
    if (original.previous_response_id && original.conversation) throw new HTTPError(400, "invalid_request", "previous_response_id and conversation cannot be combined");
    const onProgress = internalProgress(original);
    const conversationId = typeof original.conversation === "string" ? original.conversation : original.conversation?.id;
    if (original.conversation && (typeof conversationId !== "string" || !conversationId)) throw new HTTPError(400, "invalid_conversation", "conversation must name an existing conversation ID");
    const previous = original.previous_response_id;
    const sessionKey = clientSessionKey(headers, original);
    const key = namespace + ":" + (conversationId ? conversationId
      : sessionKey ? "session:" + sessionKey : previous ? "response:" + previous : "response:" + randomUUID());
    if (!compressionEnabled && requestLimit === undefined && !affinityEnabled) {
      const knownAlias = conversationId
        ? await store.get(namespace, "conversation", conversationId)
        : previous ? await store.get(namespace, "response", previous)
          : sessionKey ? await store.get(namespace, "session", sessionKey) : null;
      if (!knownAlias) {
        const outgoing = { ...original, input: nonEmptyMessages(inputItems(original.input)) };
        const response = await trackedFetch(req.url, { method: req.method, headers,
          body: JSON.stringify(outgoing), signal: requestSignal, redirect: "error" });
        await copyBody(response, stream(response)); return;
      }
    }
    await locks.run(key, signal, async () => {
      const priorAffinity = previous ? (await store.get(namespace, "response", previous))?.affinityId : undefined;
      await loadAffinity(conversationId ? "conversation:" + conversationId : priorAffinity
        ?? (sessionKey ? "session:" + sessionKey : "request:" + randomUUID()), !!(conversationId || priorAffinity || sessionKey));
      const incoming = nonEmptyMessages(inputItems(original.input));
      let base = [], requests = 0, alias, historyComplete = true, localPrevious = false;
      resetGenerationCounters = () => { requests = 0; };
      if (conversationId) {
        alias = await store.get(namespace, "conversation", conversationId) ?? { upstreamId: conversationId, requests: 0 };
        upstreamSessionId = rotationState(alias, requestLimit).upstreamSessionId;
        if (alias.pending) {
          if (!alias.pending.id) throw new HTTPError(409, "ambiguous_conversation_request", "A prior conversation request has an uncertain outcome; reconcile the upstream request before resuming this conversation");
          const recovered = await json("GET", new URL(upstreamURL.toString() + "/" + encodeURIComponent(alias.pending.id)), undefined, undefined, rotationState(alias.pending, requestLimit).upstreamSessionId);
          if (!TERMINAL_STATUS.has(recovered.status)) throw new HTTPError(409, "response_not_finished", "Prior conversation response has not completed");
          const recoveredRequests = rotationState(alias.pending, requestLimit).requests;
          await store.put(namespace, "response", recovered.id, {
            history: [...alias.pending.history, ...recovered.output], historyComplete: alias.pending.historyComplete, affinityId: alias.pending.affinityId,
            requests: ["completed", "incomplete"].includes(recovered.status) ? recoveredRequests : rotationState(alias, requestLimit).requests,
            status: recovered.status, original: alias.pending.original,
            upstreamSessionId: rotationState(alias.pending, requestLimit).upstreamSessionId, rotationVersion: ROTATION_VERSION,
          });
          const succeeded = ["completed", "incomplete"].includes(recovered.status);
          alias = { upstreamId: succeeded ? (alias.pending.upstreamId ?? alias.upstreamId) : alias.upstreamId, requests: succeeded ? recoveredRequests : rotationState(alias, requestLimit).requests,
            upstreamSessionId: succeeded ? rotationState(alias.pending, requestLimit).upstreamSessionId : rotationState(alias, requestLimit).upstreamSessionId, rotationVersion: ROTATION_VERSION };
          await store.put(namespace, "conversation", conversationId, alias);
          upstreamSessionId = rotationState(alias, requestLimit).upstreamSessionId;
        }
        if (compressionEnabled) base = await listConversation(alias.upstreamId);
        else historyComplete = false;
        requests = rotationState(alias, requestLimit).requests;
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
            ...(record.noticeItems || record.noticeItem ? { localReply: recovered } : {}),
            requests: ["completed", "incomplete"].includes(recovered.status) ? record.requests : record.failedRequests ?? record.previousRequests ?? 0 };
          await store.put(namespace, "response", previous, record);
          if (sessionKey && record.sessionKey === sessionKey && ["completed", "incomplete"].includes(recovered.status)) {
            const current = storedRotationState(await store.get(namespace, "session", sessionKey), requestLimit);
            // Publish recovered success only if this session has not already
            // advanced independently since the interrupted request began.
            if (current.requests === record.previousRequests && current.upstreamSessionId === record.previousUpstreamSessionId)
              await store.put(namespace, "session", sessionKey, { requests: record.requests,
                upstreamSessionId: rotationState(record, requestLimit).upstreamSessionId, rotationVersion: ROTATION_VERSION });
          }
        }
        base = record.history; requests = rotationState(record, requestLimit).requests;
        localPrevious = !!record.localReply;
      } else if (sessionKey) {
        const session = await store.get(namespace, "session", sessionKey);
        ({ upstreamSessionId, requests } = rotationState(session, requestLimit));
      }
      // A stable client session owns one counter even when it branches from an
      // older response. Snapshots still retain their original retrieval route.
      if (previous && sessionKey) {
        const session = await store.get(namespace, "session", sessionKey);
        if (session) ({ upstreamSessionId, requests } = rotationState(session, requestLimit));
      }

      const oldRequests = requests;
      const previousUpstreamSessionId = upstreamSessionId;
      let targetConversationId = alias?.upstreamId;
      let body = structuredClone(original);
      body.input = incoming;
      let full = { ...body, input: [...base, ...incoming] };
      delete full.previous_response_id; delete full.conversation;
      if (localPrevious) { body.input = full.input; delete body.previous_response_id; }
      const replayKeys = compressionEnabled && !previous && !conversationId && (!affinityEnabled || sessionKey)
        ? historyPrefixKeys(body, incoming, policy, sessionKey, affinityScope(summaryContexts.get(provider).scope)) : null;
      let matchedPrefix = 0;
      if (replayKeys) {
        // Longest matching historical prefix, not a client-supplied session ID.
        // Persist only prefixes that have actually been compacted; the client
        // can continue replaying its unmodified history, including store:false.
        for (let i = replayKeys.length - 1; i >= 0; i--) {
          const cached = await store.get(namespace, "prefix", replayKeys[i]);
          if (!cached || (affinityEnabled && cached.affinityKey !== affinity.binding?.key)) continue;
          if (!Array.isArray(cached.input)) throw new Error("invalid history prefix record");
          full.input = [...cached.input, ...incoming.slice(i + 1)];
          body.input = full.input;
          matchedPrefix = i + 1;
          break;
        }
      }
      if (policy.diagnostics) await diagnostic({ event: "planning", session: sessionKey, stream: original.stream === true,
        chain: conversationId ? "conversation" : previous ? "previous_response" : "full_history",
        maxMessages: policy.maxMessages ?? null, compactionTargetRatio: policy.compactionTargetRatio ?? 0.5,
        maxRetainedRatio: policy.maxRetainedRatio ?? null, cache: { eligible: !!replayKeys, matchedPrefix },
        incoming: describeItems(incoming), effective: describeItems(full.input),
        compressionRequired: compressionEnabled && !within(full.input, "responses", policy) });
      if (requestLimit !== undefined && requests >= requestLimit) { upstreamSessionId = randomUUID(); rotatedSessionId = upstreamSessionId; requests = 0; }
      let compacted = null;
      if (compressionEnabled && !within(full.input, "responses", policy)) {
        try { compacted = await compactSession(full, policy, {
          protectedItems: conversationId ? incoming.length : 0,
          nativePost: async (payload) => {
            const response = await requireCompactionSuccess(await upstream("POST", upstreamURL, payload, requestSignal,
              upstreamSessionId, policy.responses?.timeoutMs ?? 25000, onProgress));
            return parseNativeResponse(await readText(response.body));
          },
          compactPost: async (payload) => {
            const response = await requireCompactionSuccess(await upstream("POST", new URL(upstreamURL.toString() + "/compact"), payload,
              requestSignal, upstreamSessionId, policy.responses?.timeoutMs ?? 25000, onProgress));
            return readJSON(response.body);
          },
          summarySameProvider: !summaryContexts.get(provider).target,
          summaryPost: (payload) => summaryPost(payload, upstreamSessionId, full.prompt_cache_key, onProgress),
          // A foreign summarizer cannot interpret provider-bound encrypted state.
          // Only that stage may need the client's original plaintext history.
          ...(matchedPrefix && summaryContexts.get(provider).target ? { fallbackBody: { ...full, input: incoming } } : {}),
        }); } catch (error) { await diagnostic({ event: "compaction_failed" }); throw error; }
        if (policy.diagnostics) await diagnostic({ event: "compaction_completed", method: compacted[COMPACTION_KIND], noticeEnabled: policy.compactionNotice === true, output: describeItems(compacted.input) });
      }
      if (compacted) {
        full = compacted;
        if (conversationId) {
          const split = compacted[FORCED_COMPACTION] ? compacted.input.length - 1 : compacted.input.length - incoming.length;
          if (split < 0) throw new Error("compaction changed the current input item count");
          const retained = compacted.input.slice(0, split);
          const created = await json("POST", conversationsURL, { items: retained.slice(0, 20) });
          if (typeof created.id !== "string" || !created.id) throw new HTTPError(502, "invalid_upstream_state", "Upstream did not create a conversation");
          for (let offset = 20; offset < retained.length; offset += 20)
            await json("POST", new URL(conversationURL(created.id).toString() + "/items"), { items: retained.slice(offset, offset + 20) });
          targetConversationId = created.id;
          body.conversation = created.id;
          body.input = compacted.input.slice(split);
        } else {
          body.input = compacted.input;
          delete body.previous_response_id;
        }
      } else if (conversationId) body.conversation = alias.upstreamId;

      if (compacted && replayKeys?.length) await store.put(namespace, "prefix", replayKeys.at(-1), { input: full.input, affinityKey: affinity?.binding?.key });
      const notice = prefixes(progress, compacted && policy.compactionNotice ? compactionNotice("responses", original, compacted[COMPACTION_KIND], compacted.input.length) : null);
      const noticeOutput = progress?.output ?? (notice && original.stream ? stream(new Response(null, { headers: { "content-type": "text/event-stream" } })) : null);
      if (noticeOutput) await notice.start(noticeOutput);

      const pending = { history: full.input, historyComplete, requests: requests + 1, previousRequests: oldRequests, affinityId,
        failedRequests: affinityEnabled && upstreamSessionId !== previousUpstreamSessionId ? 0 : oldRequests,
        sessionKey, previousUpstreamSessionId,
        original: { previous_response_id: previous, conversation: conversationId }, upstreamId: targetConversationId, upstreamSessionId, rotationVersion: ROTATION_VERSION };
      if (conversationId) {
        // Keep the old alias until inference succeeds. In pack/summary mode,
        // part of the compacted history can be embedded in the new input; an
        // unused shadow is not yet a complete replacement for the old one.
        alias = { ...alias, pending };
        await store.put(namespace, "conversation", conversationId, alias);
      }
      const response = await upstream("POST", upstreamURL, withContextWindowPrompt(body, protocol, policy));
      if (response.ok) {
        pending.upstreamSessionId = upstreamSessionId;
        pending.requests = requests + 1;
        pending.failedRequests = affinityEnabled && upstreamSessionId !== previousUpstreamSessionId ? 0 : oldRequests;
        if (conversationId) await store.put(namespace, "conversation", conversationId, alias);
      }
      if (!response.ok) {
        await diagnostic({ event: "inference_rejected", status: response.status });
        // A gateway may return 5xx/408 AFTER inference ran. In particular,
        // Bun's HTTP server can represent a destroyed connection as a 502.
        // Keep the pending journal unless the upstream explicitly rejected
        // the request, so retrying cannot silently execute it twice.
        if (conversationId && response.status < 500 && response.status !== 408)
          await store.put(namespace, "conversation", conversationId, { upstreamId: alias.upstreamId, requests: rotationState(alias, requestLimit).requests, upstreamSessionId: rotationState(alias, requestLimit).upstreamSessionId, rotationVersion: ROTATION_VERSION });
        await copyBody(response, noticeOutput ?? stream(response)); return;
      }
      let committed = false;
      let observedId;
      async function observe(reply) {
        if (reply.id === observedId || committed) return;
        observedId = reply.id;
        if (original.store !== false || conversationId) await persistAffinity();
        if (original.store !== false || conversationId) await store.put(namespace, "response", reply.id, { ...pending, status: "in_progress" });
        if (notice && (original.store !== false || conversationId)) await store.put(namespace, "response", notice.id, {
          ...pending, status: "in_progress", upstreamResponseId: reply.id, noticeItems: notice.reply({ output: [] }).output,
        });
        if (conversationId) {
          alias.pending.id = reply.id;
          await store.put(namespace, "conversation", conversationId, alias);
        }
      }
      async function commit(reply) {
        if (committed) return;
        // Missing fields only prevent durable bookkeeping; never reject the upstream reply.
        if (typeof reply?.id !== "string" || !Array.isArray(reply.output) || !TERMINAL_STATUS.has(reply.status)) return;
        if (original.store !== false || conversationId) {
          await persistAffinity();
          await store.put(namespace, "response", reply.id, {
            history: [...full.input, ...reply.output], historyComplete, affinityId, requests: ["completed", "incomplete"].includes(reply.status) ? requests + 1 : pending.failedRequests, status: reply.status,
            original: { previous_response_id: previous, conversation: conversationId },
            upstreamSessionId, rotationVersion: ROTATION_VERSION,
          });
          if (notice) {
            const localReply = notice.reply(reply);
            await store.put(namespace, "response", notice.id, {
              history: [...full.input, ...nonEmptyMessages(localReply.output)], historyComplete, affinityId,
              requests: ["completed", "incomplete"].includes(reply.status) ? requests + 1 : pending.failedRequests, status: reply.status,
              original: { previous_response_id: previous, conversation: conversationId }, localReply,
              upstreamResponseId: reply.id, upstreamSessionId, rotationVersion: ROTATION_VERSION,
            });
          }
        }
        if (conversationId) {
          const succeeded = ["completed", "incomplete"].includes(reply.status);
          await store.put(namespace, "conversation", conversationId, { upstreamId: succeeded ? targetConversationId : alias.upstreamId, requests: succeeded ? requests + 1 : rotationState(alias, requestLimit).requests,
            upstreamSessionId: succeeded ? upstreamSessionId : rotationState(alias, requestLimit).upstreamSessionId, rotationVersion: ROTATION_VERSION });
        }
        if (!conversationId && sessionKey && ["completed", "incomplete"].includes(reply.status)) {
          await store.put(namespace, "session", sessionKey, { upstreamSessionId, requests: requests + 1, rotationVersion: ROTATION_VERSION });
        }
        if (policy.diagnostics) await diagnostic({ event: "inference_completed", status: reply.status, output: describeItems(reply.output) });
        committed = true;
      }
      if (response.headers.get("content-type")?.includes("text/event-stream")) {
        try { await relaySSE(response, noticeOutput ? notice.writer(noticeOutput) : stream(response), original, commit, observe); }
        catch (error) { await diagnostic({ event: "inference_stream_failed" }); throw error; }
      }
      else {
        const text = await response.text();
        let reply;
        try { reply = JSON.parse(text); } catch {}
        await commit(reply);
        if (noticeOutput) { await noticeOutput.write(new TextEncoder().encode(text)); await noticeOutput.close(); }
        else if (reply && typeof reply === "object" && !reply.error && (original.previous_response_id || original.conversation || (notice && Array.isArray(reply.output))))
          deliver(jsonReply(response, clientReply(notice && Array.isArray(reply.output) ? notice.reply(reply) : reply, original)));
        else deliver(new Response(text, { status: response.status, headers: headersFrom(response.headers) }));
      }
    });
  }

  const active = new Set();
  return {
    store,
    fetch(provider, input, init) {
      const req = new Request(input, init), controller = new AbortController();
      const requestTimeout = idleTimeout([req.signal, controller.signal], configured.get(provider)?.stateful.timeoutMs ?? 120000);
      let output, deliver;
      const response = new Promise((resolve) => { deliver = resolve; });
      const task = handle(req, provider, deliver, controller, (writer) => { output = writer; }, requestTimeout).catch(async (error) => {
        if (output) { await output.abort(error).catch(() => {}); return; }
        if (error instanceof CompactionError) {
          // The policy is exhausted, not a transient inference failure. Magpie
          // retries 5xx and would otherwise hide this error behind a timeout.
          deliver(Response.json({ error: compactionErrorBody(error, req, configured.get(provider), summaryContexts.get(provider)?.target?.key, upstreams) }, { status: 422 })); return;
        }
        deliver(Response.json({ error: {
          type: "magpie_autocompact_error",
          code: error instanceof HTTPError ? error.code : "session_transport_error",
          message: error instanceof HTTPError ? error.message : "Session request could not be completed safely",
        } }, { status: error instanceof HTTPError ? error.status : 502 }));
      }).finally(() => { requestTimeout.close(); active.delete(task); });
      active.add(task);
      return response;
    },
    async close() { await Promise.allSettled([...active]); await store.close(); },
  };
}
