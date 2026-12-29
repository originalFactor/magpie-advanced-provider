import type { JsonObject, Protocol } from "./types.ts";
import { inboundFields, outboundFields, type FieldPolicy } from "./gateway-fields.ts";

export const IR_VERSION = 1;

export type ItemKind = "message" | "reasoning" | "function_call" | "function_call_output"
  | "builtin_call" | "builtin_output" | "compaction" | "extension";
export interface IRItem {
  kind: ItemKind;
  protocol: Protocol;
  raw: JsonObject;
  role?: string;
  id?: string;
  callId?: string;
  name?: string;
  arguments?: string;
  parts: IRContent[];
}
export interface IRContent {
  kind: "text" | "image" | "audio" | "file" | "refusal" | "thinking" | "redacted_thinking" | "extension";
  raw: JsonObject | string;
}

// Ordered items retain the source object, including nested provider extensions.
// One Chat message or Messages turn can contain multiple independent items.
function content(raw: JsonObject | string): IRContent {
  const type = typeof raw === "string" ? "text" : raw.type;
  switch (type) {
    case "text": case "input_text": case "output_text": case "summary_text": return { kind: "text", raw };
    case "image": case "input_image": case "image_url": return { kind: "image", raw };
    case "input_audio": case "audio": case "output_audio": return { kind: "audio", raw };
    case "document": case "file": case "input_file": return { kind: "file", raw };
    case "refusal": case "thinking": case "redacted_thinking": return { kind: type, raw };
    default: return { kind: "extension", raw };
  }
}

function itemKind(type: string): ItemKind {
  if (type === "function_call" || type === "tool_use" || type === "function") return "function_call";
  if (type === "function_call_output" || type === "tool_result") return "function_call_output";
  if (["reasoning", "thinking", "redacted_thinking"].includes(type)) return "reasoning";
  if (type === "compaction" || type === "compaction_summary") return "compaction";
  if (/(_call|_tool_use|_search|_approval_request)$/.test(type)) return "builtin_call";
  if (/(_output|_result|_approval_response)$/.test(type)) return "builtin_output";
  return "extension";
}

export function itemsOf(protocol: Protocol, input: unknown): IRItem[] {
  const items: IRItem[] = [];
  function add(raw: JsonObject, kind: ItemKind, parts: IRContent[] = []) {
    const fn = raw.function ?? raw;
    items.push({ protocol, kind, raw, parts, role: raw.role, id: raw.id,
      callId: raw.call_id ?? raw.tool_call_id ?? raw.tool_use_id ?? raw.id, name: fn.name,
      arguments: fn.arguments ?? (kind === "function_call" && raw.input !== undefined ? JSON.stringify(raw.input) : undefined) });
  }
  for (const value of Array.isArray(input) ? input : typeof input === "string" ? [input] : []) {
    const raw = typeof value === "string" ? { role: "user", content: value } : value;
    if (!raw || typeof raw !== "object") continue;
    if (raw.role === "tool" || raw.role === "function" || (!raw.role && raw.type !== "message")) {
      const body = raw.output ?? raw.content ?? raw.summary ?? raw.thinking;
      add(raw, raw.role ? "function_call_output" : itemKind(raw.type),
        (Array.isArray(body) ? body : typeof body === "string" ? [body] : []).filter(Boolean).map(content));
      continue;
    }
    let parts: IRContent[] = [];
    function flush() {
      if (parts.length) add(raw, "message", parts);
      parts = [];
    }
    if (raw.reasoning_content || raw.reasoning) add(raw, "reasoning", [content(raw.reasoning_content ?? raw.reasoning)]);
    for (const block of Array.isArray(raw.content) ? raw.content : typeof raw.content === "string" ? [raw.content] : []) {
      if (!block) continue;
      const kind = itemKind(block.type);
      if (kind === "extension") parts.push(content(block));
      else { flush(); add(block, kind, [content(block)]); }
    }
    if (raw.refusal) parts.push(content({ type: "refusal", refusal: raw.refusal }));
    if (raw.audio) parts.push(content({ type: "audio", ...raw.audio }));
    flush();
    if (Array.isArray(raw.tool_calls)) for (const call of raw.tool_calls) if (call) add(call, itemKind(call.type));
    if (raw.function_call) add(raw.function_call, "function_call");
    if (!raw.content && !raw.tool_calls && !raw.function_call && !raw.refusal && !raw.audio) add(raw, "message");
  }
  return items;
}

export function inboundIR(protocol: Protocol, body: JsonObject, headers?: Headers) {
  const fields = inboundFields(protocol, body, headers);
  const input = itemsOf(protocol, protocol === "responses" ? body.input : body.messages);
  const instructions = protocol === "chat" ? input.filter((item) => item.role === "system" || item.role === "developer")
    : protocol === "responses" ? body.instructions : body.system;
  const sampling = { temperature: body.temperature, topP: body.top_p, topK: fields.options.top_k, seed: fields.options.seed,
    frequencyPenalty: fields.options.frequency_penalty, presencePenalty: fields.options.presence_penalty,
    stop: protocol === "chat" ? body.stop : protocol === "anthropic" ? body.stop_sequences : undefined };
  const reasoning = { effort: fields.generation.effort, budgetTokens: body.thinking?.budget_tokens,
    summary: body.reasoning?.summary, thinking: body.thinking };
  const cache = { key: body.prompt_cache_key, retention: body.prompt_cache_retention, control: body.cache_control };
  return { ...fields, irVersion: IR_VERSION, input, instructions, sampling, reasoning, cache, wire: body, stream: body.stream === true };
}

export type RequestIR = ReturnType<typeof inboundIR> & { responseFields?: JsonObject; developerInstructions?: boolean };

// A native projection preserves the original grouping, nullable options and
// extension paths. Only reserialize when the policy actually changes a field.
export function nativeBody(ir: RequestIR, policy?: FieldPolicy): JsonObject {
  const allowed = outboundFields(ir, ir.source, policy);
  let body = ir.wire;
  function remove(key: string) {
    if (!Object.hasOwn(body, key)) return;
    if (body === ir.wire) body = { ...body };
    delete body[key];
  }
  for (const [key] of ir.extensions) if (!Object.hasOwn(allowed, key)) remove(key);
  if (ir.source === "anthropic" && ir.headers.some(([name, version]) => name === "anthropic-version" && version >= "2026-10-21")) {
    for (const key of ["temperature", "top_p", "top_k"]) remove(key);
  }
  return body;
}

export interface GatewayError {
  status: number;
  code: "invalid_request" | "auth" | "rate_limit" | "upstream" | "content_filter" | "timeout";
  message: string;
  param?: string;
  raw: unknown;
  retryable: boolean;
}

export function upstreamError(text: string, status: number): GatewayError {
  let raw: JsonObject | undefined;
  try { raw = JSON.parse(text); } catch { /* 非 JSON 错误只公开状态码。 */ }
  const detail = raw?.error ?? raw;
  const code = status === 401 || status === 403 ? "auth" : status === 429 ? "rate_limit"
    : status === 408 || status === 504 ? "timeout" : detail?.code === "content_filter" ? "content_filter"
    : status === 400 || status === 422 ? "invalid_request" : "upstream";
  const message = detail?.message ?? raw?.message;
  return { status, code, raw: raw ?? text, retryable: status === 408 || status === 429 || status >= 500,
    ...(typeof detail?.param === "string" ? { param: detail.param } : {}),
    message: typeof message === "string" && message ? message : `Upstream returned HTTP ${status}` };
}
