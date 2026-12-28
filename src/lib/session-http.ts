import { HTTPError } from "./session-request.ts";
import { failureCode, failureMessage } from "./diagnostics.ts";
import type { Policy } from "./core.ts";
import { stripCompactionNotice } from "./compaction-notice.ts";
import { CONTEXT_WINDOW_PROMPT } from "./compaction-prompts.ts";
import type { CompactionError } from "./session-compaction.ts";
import { createSseParser } from "./sse.ts";
import type { JsonObject, Protocol } from "./types.ts";

export interface StreamOutput {
  write(bytes: Uint8Array): Promise<unknown>;
  close(): Promise<unknown>;
}

const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "accept-encoding", "upgrade", "proxy-authorization", "proxy-authenticate", "trailer", "te"]);
const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled"]);

export function headersFrom(source?: HeadersInit) {
  return new Headers([...new Headers(source)].filter(([key]) => !HOP.has(key.toLowerCase())));
}

export function jsonReply(upstream: Response, value: unknown) {
  const headers = headersFrom(upstream.headers);
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify(value), { status: upstream.status, headers });
}

export const BODY_LIMIT = 16 * 1024 * 1024;

async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number, message: string) {
  if (!body) return new Uint8Array(0);
  let buffer = new Uint8Array(Math.min(16 * 1024, Math.max(1, limit)));
  let size = 0;
  for await (const chunk of body) {
    if (!chunk?.byteLength) continue;
    if (size + chunk.byteLength > limit) throw new HTTPError(413, "body_too_large", message);
    if (size + chunk.byteLength > buffer.byteLength) {
      const next = new Uint8Array(Math.min(limit, Math.max(buffer.byteLength * 2, size + chunk.byteLength)));
      next.set(buffer.subarray(0, size));
      buffer = next;
    }
    buffer.set(chunk, size);
    size += chunk.byteLength;
  }
  return buffer.subarray(0, size);
}

export async function readText(body: ReadableStream<Uint8Array> | null, limit = BODY_LIMIT) {
  const bytes = await readLimited(body, limit, "Response body exceeds the configured limit");
  return bytes.byteLength ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8") : "";
}

export async function readBytes(body: ReadableStream<Uint8Array> | null, limit = BODY_LIMIT): Promise<ArrayBuffer> {
  const bytes = await readLimited(body, limit, "Request body exceeds the configured limit");
  const output = new Uint8Array(bytes.byteLength);
  output.set(bytes);
  return output.buffer;
}

export async function readBodyPrefix(body: ReadableStream<Uint8Array> | null, limit = 64 * 1024) {
  if (!body) return "";
  const reader = body.getReader(), decoder = new TextDecoder();
  let text = "", size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limit - size;
      if (value.byteLength > remaining) {
        if (remaining > 0) text += decoder.decode(value.subarray(0, remaining), { stream: true });
        void reader.cancel().catch(() => {});
        break;
      }
      text += decoder.decode(value, { stream: true });
      size += value.byteLength;
      if (size >= limit) { void reader.cancel().catch(() => {}); break; }
    }
  } catch { /* Keep the prefix captured before the failure. */ }
  return text + decoder.decode();
}

export async function readJSON(body: ReadableStream<Uint8Array> | null): Promise<JsonObject> {
  const text = await readText(body);
  try { return JSON.parse(text); }
  catch { throw new HTTPError(502, "invalid_json", "Invalid JSON response"); }
}

export function upstreamError(status: number, detail?: JsonObject | null) {
  return new HTTPError(status, typeof detail?.code === "string" ? detail.code : typeof detail?.type === "string" ? detail.type : "upstream_http_error",
    typeof detail?.message === "string" ? detail.message : `Upstream returned HTTP ${status}`);
}

export async function requireUpstreamSuccess(response: Response) {
  if (response.ok) return response;
  let detail;
  try { detail = (await readJSON(response.body))?.error; } catch {}
  throw upstreamError(response.status, detail);
}

export function errorBody(error: unknown, req: Request, policy: { stateful?: { apiKeyEnv?: string } } | undefined,
  summaryCredential: string | undefined, upstreams: ReadonlyMap<string, { redact(text: string): string }>) {
  const values = [req.headers.get("authorization"), req.headers.get("api-key"), req.headers.get("x-api-key"),
    policy?.stateful?.apiKeyEnv && process.env[policy.stateful.apiKeyEnv], summaryCredential].filter((value): value is string => !!value);
  for (const value of [...values]) if (/^Bearer\s+/i.test(value)) values.push(value.replace(/^Bearer\s+/i, ""));
  const clean = (text: unknown) => [...upstreams.values()].reduce((result, upstream) => upstream.redact(result),
    values.reduce((result, value) => result.split(value).join("[REDACTED]"), String(text)))
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]").replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]").slice(0, 1500);
  if (error instanceof HTTPError) return { type: "magpie_autocompact_error", code: clean(error.code), message: clean(error.message), status: error.status };
  const failures = (error as CompactionError | null)?.attempts;
  if (!failures) {
    const code = failureCode(error);
    const detail = clean(failureMessage(error));
    return { type: "magpie_autocompact_error", code: "session_transport_error",
      message: detail ? `Session request could not be completed safely: ${detail}` : `Session request could not be completed safely (${code})`, reason: code };
  }
  const attempts = failures.map((attempt) => ({ ...attempt, code: clean(attempt.code), message: clean(attempt.message) }));
  return { type: "magpie_autocompact_error", code: "compaction_failed",
    message: "All configured compaction methods failed: " + attempts.map((a) => `${a.method}${a.status ? ` (HTTP ${a.status})` : ""}: ${a.message}`).join("; "), attempts };
}

export function inputItems(input?: unknown): JsonObject[] {
  if (input === undefined || input === null) return [];
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input) || input.some((x) => !x || typeof x !== "object" || Array.isArray(x))) throw new HTTPError(400, "invalid_input", "input must be a string or an array of items");
  return input;
}

export function emptyMessage(item: JsonObject) {
  if (typeof item.role !== "string" || (item.type !== undefined && item.type !== "message")) return false;
  if (item.role === "tool" || item.role === "function" || item.tool_calls?.length || item.function_call) return false;
  if (typeof item.content === "string") return !item.content.trim();
  if (!Array.isArray(item.content)) return false;
  return item.content.every((part) => part && typeof part === "object"
    && ["text", "input_text", "output_text"].includes(part.type) && typeof part.text === "string" && !part.text.trim());
}

export function nonEmptyMessages(items: JsonObject[]) {
  return items.map(stripCompactionNotice).filter((item) => !emptyMessage(item));
}

export function withContextWindowPrompt(body: JsonObject, protocol: Protocol, policy: Policy): JsonObject {
  const configured = policy.contextWindowPrompt;
  if (!policy.maxMessages || configured === undefined || configured === false) return body;
  const prompt = (configured === true ? CONTEXT_WINDOW_PROMPT : configured).replaceAll("{n}", String(policy.maxMessages));
  const append = (content: unknown) => Array.isArray(content) ? [...content, { type: "text", text: prompt }]
    : content ? `${content}\n\n${prompt}` : prompt;
  if (protocol !== "chat") {
    const key = protocol === "responses" ? "instructions" : "system";
    return { ...body, [key]: append(body[key]) };
  }
  const messages: JsonObject[] = body.messages.slice();
  const index = messages.findIndex((message) => message.role === "system");
  if (index < 0) messages.unshift({ role: "system", content: prompt });
  else messages[index] = { ...messages[index], content: append(messages[index].content) };
  return { ...body, messages };
}

export function clientReply(reply: JsonObject, original: JsonObject) {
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
export function outputStream(upstream: Response, deliver: (response: Response) => void, controller: AbortController, signal: AbortSignal) {
  const channel = new TransformStream<Uint8Array, Uint8Array>(), reader = channel.readable.getReader();
  let finished = false, onAbort: () => void;
  const cleanup = () => { finished = true; signal.removeEventListener("abort", onAbort); };
  const body = new ReadableStream<Uint8Array>({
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

export async function copyBody(upstream: Response, output: StreamOutput) {
  if (upstream.body) for await (const chunk of upstream.body) await output.write(chunk);
  await output.close();
}

const SSE_ERROR_EVENTS: Readonly<Record<string, true>> = { error: true, "response.failed": true, "response.cancelled": true };
function isSSEError(value: JsonObject | null | undefined) {
  return !!value && (!!value.error || SSE_ERROR_EVENTS[String(value.type)] === true);
}

// Mid-response SSE errors are terminal: response.failed/error/cancelled events
// and HTTP-2xx JSON error envelopes count as failures despite the 2xx status.
export function replyFailed(protocol: Protocol, contentType: string | null, text: string) {
  if (contentType?.includes("text/event-stream")) {
    for (const raw of text.split(/\r?\n\r?\n/)) {
      const data = raw.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      let event: JsonObject;
      try { event = JSON.parse(data); } catch { continue; }
      if (!event || typeof event !== "object") continue;
      if (isSSEError(event) || (event.response && isSSEError(event.response))) return true;
    }
    return false;
  }
  let body: JsonObject;
  try { body = JSON.parse(text); } catch { return false; }
  if (!body || typeof body !== "object") return false;
  return isSSEError(body) || (protocol !== "chat" && (body.status === "failed" || body.status === "cancelled"));
}

type ResponseObserver = (reply: JsonObject) => void | Promise<void>;

export async function relaySSE(upstream: Response, output: StreamOutput, original: JsonObject, commit: ResponseObserver, observe: ResponseObserver,
  onTerminalError?: () => void, onEvent?: (event: JsonObject) => void) {
  const encoder = new TextEncoder();
  const write = (text: string) => output.write(encoder.encode(text));
  let terminal = false, failed = false;
  async function frame(raw: string) {
    const parts = raw.split(/\r?\n/);
    const lines = parts.filter((x) => x.startsWith("data:")).map((x) => x.slice(5).replace(/^ /, ""));
    if (!lines.length || lines.join("\n") === "[DONE]") { await write(raw); return; }
    let event: JsonObject;
    try { event = JSON.parse(lines.join("\n")); } catch { await write(raw); return; }
    if (!failed && (isSSEError(event) || (event?.response && typeof event.response === "object" && isSSEError(event.response)))) {
      failed = true; onTerminalError?.();
    }
    if (!failed && !terminal && event) onEvent?.(event);
    if (event?.response && typeof event.response === "object") {
      if (!terminal && typeof event.response.id === "string") await observe(event.response);
      if (TERMINAL.has(event.type)) {
        if (!failed || event.response.status !== "completed") await commit(event.response);
        terminal = true;
      }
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
  try {
    const parser = createSseParser();
    for await (const chunk of upstream.body!) {
      for (const event of parser.push(chunk)) await frame(event.raw);
    }
    for (const event of parser.flush()) await frame(event.raw);
    await output.close();
  } finally {
    if (!terminal && !failed) onTerminalError?.();
  }
}

export async function relayMessageSSE(response: Response, output: StreamOutput, protocol: Protocol, commit: () => void | Promise<void>, choices = 1, onTerminalError?: () => void) {
  const encoder = new TextEncoder(), finished = new Set<number>();
  let terminal = false, stopReason: string | undefined, failed = false;
  async function frame(raw: string) {
    const data = raw.split(/\r?\n/).filter((s) => s.startsWith("data:")).map((s) => s.slice(5).trimStart()).join("\n");
    if (data && data !== "[DONE]") {
      let event: JsonObject;
      try { event = JSON.parse(data); } catch { await output.write(encoder.encode(raw)); return; }
      if (!event || typeof event !== "object") { await output.write(encoder.encode(raw)); return; }
      if (isSSEError(event)) {
        if (!failed) { failed = true; onTerminalError?.(); }
        await output.write(encoder.encode(raw)); return;
      }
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
  try {
    const parser = createSseParser();
    for await (const chunk of response.body!) {
      for (const event of parser.push(chunk)) await frame(event.raw);
    }
    for (const event of parser.flush()) await frame(event.raw);
    await output.close();
  } finally {
    if (!terminal && !failed) onTerminalError?.();
  }
}

