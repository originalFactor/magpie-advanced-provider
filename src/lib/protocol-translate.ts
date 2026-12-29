import { inboundIR, nativeBody, itemsOf, type RequestIR, type IRItem } from "./gateway-ir.ts";
import { outboundFields } from "./gateway-fields.ts";
import type { FieldPolicy } from "./gateway-fields.ts";
import type { JsonObject, Protocol } from "./types.ts";
import { createSseParser, SSE_EVENT_LIMIT, type SseFrame } from "./sse.ts";

export class TranslationError extends Error {
  constructor(message: string) { super(message); this.name = "TranslationError"; }
}

export type CanonicalPart = { cacheControl?: JsonObject } & (
  | { type: "text"; text: string }
  | { type: "image"; url?: string; data?: string; mediaType?: string; detail?: string; fileId?: string }
  | { type: "file"; url?: string; data?: string; mediaType?: string; fileId?: string; filename?: string }
  | { type: "audio"; data: string; format: string }
  | { type: "refusal"; text: string }
  | { type: "native"; protocol: Protocol; raw: JsonObject; kind: "item" | "part" | "message" }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; callId: string; content: string | JsonObject[]; protocol?: Protocol; isError?: boolean }
  | { type: "reasoning"; text: string }
  | { type: "opaque"; protocol: Protocol; raw: JsonObject; source?: string });

export interface CanonicalMessage {
  role: "system" | "user" | "assistant";
  parts: CanonicalPart[];
}

export interface CanonicalTool {
  name: string;
  description?: string;
  parameters: JsonObject;
  builtin?: JsonObject;
  strict?: boolean;
  cacheControl?: JsonObject;
}

export type CanonicalToolChoice = "auto" | "none" | "required" | { name: string };

export type CanonicalRequest = RequestContent & RequestIR;

interface RequestContent {
  model: string;
  messages: CanonicalMessage[];
  tools: CanonicalTool[];
  toolChoice?: CanonicalToolChoice;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  stream: boolean;
  previousResponseId?: string;
  conversation?: string;
}

export interface CanonicalUsage {
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  raw?: JsonObject;
  protocol?: Protocol;
  inputTokens: number;
  outputTokens: number;
}

export interface CanonicalResponse {
  id?: string;
  model?: string;
  output?: IRItem[];
  native?: { protocol: Protocol; body: JsonObject };
  parts: CanonicalPart[];
  finishReason: "stop" | "length" | "tool_calls" | "content_filter" | "refusal" | "pause_turn" | "stop_sequence" | "error";
  usage: CanonicalUsage;
}

export type CanonicalStreamEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_args"; index: number; delta: string }
  | { type: "start"; id?: string; model?: string }
  | { type: "item_start" | "item_end"; index: number; item: JsonObject }
  | { type: "ping" }
  | { type: "signature"; index: number; delta: string }
  | { type: "refusal"; text: string }
  | { type: "snapshot"; response: CanonicalResponse }
  | ({ type: "usage" } & Partial<CanonicalUsage>)
  | { type: "finish"; reason: CanonicalResponse["finishReason"] }
  | { type: "error"; message: string };

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => typeof value === "string" ? value : undefined;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const unsupported: (message: string) => never = (message) => { throw new TranslationError(message); };

function parseDataUrl(url: string): { data?: string; mediaType?: string; url?: string } {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (!match) return { url };
  return { mediaType: match[1] ?? "application/octet-stream", data: match[3] ?? "" };
}

function parseImageUrl(value: unknown): CanonicalPart {
  if (typeof value === "string") return { type: "image", ...parseDataUrl(value) };
  if (isObject(value) && typeof value.url === "string") return { type: "image", ...parseDataUrl(value.url), detail: str(value.detail) };
  return unsupported("图像输入格式不支持转换");
}

function parseFile(raw: JsonObject): Extract<CanonicalPart, { type: "file" }> {
  const file = raw.file ?? raw;
  const source = file.source ?? {};
  const data = typeof file.file_data === "string" && file.file_data.startsWith("data:") ? parseDataUrl(file.file_data) : {};
  return { type: "file", ...data, filename: file.filename ?? file.title, fileId: file.file_id ?? source.file_id,
    url: file.file_url ?? source.url ?? data.url, data: source.data ?? data.data ?? file.file_data,
    mediaType: source.media_type ?? data.mediaType };
}

function encodeFile(part: Extract<CanonicalPart, { type: "file" }>, target: Protocol) {
  if (target === "anthropic") {
    const source = part.fileId ? { type: "file", file_id: part.fileId } : part.url ? { type: "url", url: part.url }
      : { type: "base64", media_type: part.mediaType ?? "application/pdf", data: part.data };
    return { type: "document", source, ...(part.filename ? { title: part.filename } : {}) };
  }
  if (target === "chat" && part.url) unsupported("Chat 文件需要 file_id 或内联数据");
  const file = { ...(part.fileId ? { file_id: part.fileId } : {}), ...(part.filename ? { filename: part.filename } : {}),
    ...(part.url ? { file_url: part.url } : {}), ...(part.data ? { file_data: `data:${part.mediaType ?? "application/pdf"};base64,${part.data}` } : {}) };
  return target === "chat" ? { type: "file", file } : { type: "input_file", ...file };
}

function lastMessage(messages: CanonicalMessage[], role: CanonicalMessage["role"]): CanonicalMessage | undefined {
  const last = messages.at(-1);
  if (last?.role === role) return last;
  const created = { role, parts: [] as CanonicalPart[] };
  messages.push(created);
  return created;
}

function parseResponsesInput(input: unknown, messages: CanonicalMessage[]) {
  if (typeof input === "string") { messages.push({ role: "user", parts: [{ type: "text", text: input }] }); return; }
  if (!Array.isArray(input)) unsupported("Responses input 必须是字符串或数组");
  for (const item of input) {
    if (!isObject(item)) unsupported("Responses input 项必须是对象");
    const type = str(item.type);
    if (type === "function_call") {
      const call = lastMessage(messages, "assistant")!;
      call.parts.push({ type: "tool_call", id: str(item.call_id) ?? str(item.id) ?? unsupported("function_call 缺少 call_id"),
        name: str(item.name) ?? unsupported("function_call 缺少 name"), arguments: str(item.arguments) ?? "" });
      continue;
    }
    if (type === "function_call_output") {
      const role = "user";
      const message = lastMessage(messages, role)!;
      message.parts.push({ type: "tool_result", callId: str(item.call_id) ?? unsupported("function_call_output 缺少 call_id"),
        protocol: "responses", content: Array.isArray(item.output) || typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "") });
      continue;
    }
    if (type === "reasoning" && !item.encrypted_content && Array.isArray(item.summary)) {
      lastMessage(messages, "assistant")!.parts.push({ type: "reasoning", text: item.summary.map((part: JsonObject) => part.text ?? "").join("") });
      continue;
    }
    if (type === "reasoning" || item.encrypted_content !== undefined) {
      const message = lastMessage(messages, "assistant")!;
      message.parts.push({ type: "opaque", protocol: "responses", raw: item });
      continue;
    }
    if (!item.role && type) {
      lastMessage(messages, type.endsWith("_output") ? "user" : "assistant")!.parts.push({ type: "native", protocol: "responses", raw: item, kind: "item" });
      continue;
    }
    const role = str(item.role);
    if (!role || !["system", "developer", "user", "assistant"].includes(role)) unsupported(`Responses input 项类型 ${type ?? role ?? "未知"} 不支持转换`);
    const canonicalRole = role === "developer" || role === "system" ? "system" : role as "user" | "assistant";
    const message = lastMessage(messages, canonicalRole)!;
    if (type === "message" && Array.isArray(item.content) && item.content.length === 0) continue;
    const content = item.content;
    if (typeof content === "string") { message.parts.push({ type: "text", text: content }); continue; }
    if (!Array.isArray(content)) unsupported("Responses 消息 content 必须是字符串或数组");
    for (const rawPart of content) {
      if (typeof rawPart === "string") { message.parts.push({ type: "text", text: rawPart }); continue; }
      if (!isObject(rawPart)) unsupported("Responses 消息内容项必须是对象");
      const partType = str(rawPart.type);
      if (partType === "refusal") message.parts.push({ type: "refusal", text: str(rawPart.refusal) ?? "" });
      else if (partType === "input_text" || partType === "output_text" || partType === "text") {
        message.parts.push({ type: "text", text: str(rawPart.text) ?? str(rawPart.refusal) ?? "" });
      } else if (partType === "input_image") {
        const image: CanonicalPart = rawPart.file_id ? { type: "image" as const, fileId: rawPart.file_id } : parseImageUrl(rawPart.image_url ?? rawPart.url);
        if (image.type === "image") image.detail = rawPart.detail;
        message.parts.push(image);
      } else if (partType === "input_audio" && typeof rawPart.audio_url === "string") {
        const audio = parseDataUrl(rawPart.audio_url);
        const format = audio.mediaType === "audio/mpeg" || audio.mediaType === "audio/mp3" ? "mp3" : audio.mediaType === "audio/wav" ? "wav" : undefined;
        if (format && audio.data) message.parts.push({ type: "audio", data: audio.data, format });
        else message.parts.push({ type: "native", kind: "part", protocol: "responses", raw: rawPart });
      } else if (partType === "input_file") message.parts.push(parseFile(rawPart));
      else message.parts.push({ type: "native", kind: "part", protocol: "responses", raw: rawPart });
    }
  }
}

function parseTools(tools: unknown, protocol: Protocol): CanonicalTool[] {
  if (tools == null) return [];
  if (!Array.isArray(tools)) unsupported(`${protocol} tools 必须是数组`);
  return tools.map((tool) => {
    if (!isObject(tool)) return unsupported(`${protocol} 工具定义必须是对象`);
    if ((protocol !== "anthropic" && tool.type !== "function") || (protocol === "anthropic" && tool.type && tool.type !== "custom")) {
      if (typeof tool.type !== "string") unsupported("工具缺少类型");
      return { name: tool.name ?? tool.type, parameters: {}, builtin: tool };
    }
    if (protocol === "responses") {
      if (tool.type !== "function" || typeof tool.name !== "string") unsupported("Responses 只支持函数工具转换");
      return { name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
        parameters: isObject(tool.parameters) ? tool.parameters : {} };
    }
    if (protocol === "chat") {
      if (tool.type !== "function" || !isObject(tool.function) || typeof tool.function.name !== "string") unsupported("Chat 只支持函数工具转换");
      return { name: tool.function.name, ...(typeof tool.function.description === "string" ? { description: tool.function.description } : {}),
        ...(typeof tool.function.strict === "boolean" ? { strict: tool.function.strict } : {}),
        parameters: isObject(tool.function.parameters) ? tool.function.parameters : {} };
    }
    if (typeof tool.name !== "string" || !isObject(tool.input_schema)) unsupported("Anthropic 只支持自定义函数工具转换");
    return { name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}), parameters: tool.input_schema,
      ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
      ...(isObject(tool.cache_control) ? { cacheControl: tool.cache_control } : {}) };
  });
}

function parseToolChoice(value: unknown, protocol: Protocol): CanonicalToolChoice | undefined {
  if (value == null) return undefined;
  if (value === "auto" || value === "none" || value === "required" || value === "any") return value === "any" ? "required" : value;
  if (!isObject(value)) return unsupported(`${protocol} tool_choice 不支持转换`);
  if (protocol === "responses" && value.type === "function" && typeof value.name === "string") return { name: value.name };
  if (protocol === "chat" && value.type === "function" && isObject(value.function) && typeof value.function.name === "string") return { name: value.function.name };
  if (protocol === "anthropic" && value.type === "tool" && typeof value.name === "string") return { name: value.name };
  if (protocol === "anthropic" && value.type === "none") return "none";
  if (protocol === "anthropic" && (value.type === "auto" || value.type === "any")) return value.type === "any" ? "required" : "auto";
  return undefined;
}

function parseStop(value: unknown, protocol: Protocol): string[] | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  return unsupported(`${protocol} 停止条件格式不支持转换`);
}

function parseResponsesRequest(body: JsonObject): CanonicalMessage[] {
  const messages: CanonicalMessage[] = [];
  if (Array.isArray(body.instructions)) parseResponsesInput(body.instructions, messages);
  if (typeof body.instructions === "string" && body.instructions.trim()) messages.push({ role: "system", parts: [{ type: "text", text: body.instructions }] });
  if (body.input !== undefined || (!body.previous_response_id && !body.conversation && !body.prompt)) parseResponsesInput(body.input, messages);
  return messages;
}

function parseChatContent(content: unknown, message: CanonicalMessage) {
  if (content === null || content === undefined) return;
  if (typeof content === "string") { message.parts.push({ type: "text", text: content }); return; }
  if (!Array.isArray(content)) unsupported("Chat 消息 content 必须是字符串或数组");
  for (const part of content) {
    if (typeof part === "string") { message.parts.push({ type: "text", text: part }); continue; }
    if (!isObject(part)) unsupported("Chat 消息内容项必须是对象");
    if (part.type === "text") message.parts.push({ type: "text", text: str(part.text) ?? "" });
    else if (part.type === "image_url") message.parts.push(parseImageUrl(part.image_url));
    else if (part.type === "file") message.parts.push(parseFile(part));
    else if (part.type === "input_audio") {
      if (!isObject(part.input_audio) || typeof part.input_audio.data !== "string" || typeof part.input_audio.format !== "string") unsupported("Chat 音频缺少 data 或 format");
      message.parts.push({ type: "audio", data: part.input_audio.data, format: part.input_audio.format });
    } else if (part.type === "refusal") message.parts.push({ type: "refusal", text: part.refusal });
    else message.parts.push({ type: "native", protocol: "chat", raw: part, kind: "part" });
  }
}

function parseChatRequest(body: JsonObject): CanonicalMessage[] {
  if (!Array.isArray(body.messages)) unsupported("Chat messages 必须是数组");
  const messages: CanonicalMessage[] = [];
  for (const raw of body.messages) {
    if (!isObject(raw)) unsupported("Chat 消息必须是对象");
    const role = raw.role;
    if (role === "system" || role === "developer") {
      const message: CanonicalMessage = { role: "system", parts: [] }; messages.push(message); parseChatContent(raw.content, message);
    } else if (role === "user") {
      const message = lastMessage(messages, "user")!; parseChatContent(raw.content, message);
    } else if (role === "assistant") {
      const message = lastMessage(messages, "assistant")!;
      if (raw.reasoning_content) message.parts.push({ type: "reasoning", text: raw.reasoning_content });
      parseChatContent(raw.content, message);
      if (raw.refusal) message.parts.push({ type: "refusal", text: raw.refusal });
      if (raw.audio || raw.function_call) message.parts.push({ type: "native", protocol: "chat", kind: "message", raw });
      if (raw.tool_calls != null) {
        if (!Array.isArray(raw.tool_calls)) unsupported("Chat tool_calls 必须是数组");
        for (const call of raw.tool_calls) {
          if (isObject(call) && call.type === "custom") {
            message.parts.push({ type: "native", protocol: "chat", kind: "message", raw });
            continue;
          }
          if (!isObject(call) || !isObject(call.function) || call.type !== "function" || typeof call.function.name !== "string") unsupported("Chat 只支持函数工具调用");
          message.parts.push({ type: "tool_call", id: str(call.id) ?? unsupported("工具调用缺少 id"), name: call.function.name, arguments: str(call.function.arguments) ?? "{}" });
        }
      }
    } else if (role === "tool") {
      const message = lastMessage(messages, "user")!;
      message.parts.push({ type: "tool_result", callId: str(raw.tool_call_id) ?? unsupported("tool 消息缺少 tool_call_id"),
        content: typeof raw.content === "string" ? raw.content : Array.isArray(raw.content)
          ? raw.content.map((part) => isObject(part) && part.type === "text" ? str(part.text) ?? "" : unsupported("tool 消息只支持文本结果")).join("") : String(raw.content ?? "") });
    } else if (role === "function") lastMessage(messages, "user")!.parts.push({ type: "native", protocol: "chat", kind: "message", raw });
    else unsupported(`Chat 角色 ${String(role)} 不支持转换`);
  }
  return messages;
}

function parseAnthropicContent(content: unknown, role: "user" | "assistant", messages: CanonicalMessage[]) {
  const message = lastMessage(messages, role)!;
  if (typeof content === "string") { message.parts.push({ type: "text", text: content }); return; }
  if (!Array.isArray(content)) unsupported("Anthropic 消息 content 必须是字符串或数组");
  for (const block of content) {
    if (typeof block === "string") { message.parts.push({ type: "text", text: block }); continue; }
    if (!isObject(block)) unsupported("Anthropic 内容块必须是对象");
    if (block.type === "text") message.parts.push({ type: "text", text: str(block.text) ?? "" });
    else if (block.type === "document") message.parts.push(parseFile(block));
    else if (block.type === "image") {
      const source = block.source;
      if (!isObject(source)) unsupported("Anthropic 图像缺少 source");
      if (source.type === "base64") message.parts.push({ type: "image", data: str(source.data) ?? "", mediaType: str(source.media_type) });
      else if (source.type === "url") message.parts.push({ type: "image", url: str(source.url) ?? "" });
      else if (source.type === "file") message.parts.push({ type: "image", fileId: source.file_id });
      else message.parts.push({ type: "native", protocol: "anthropic", kind: "part", raw: block });
    } else if (block.type === "tool_use") {
      message.parts.push({ type: "tool_call", id: str(block.id) ?? unsupported("tool_use 缺少 id"), name: str(block.name) ?? unsupported("tool_use 缺少 name"),
        arguments: JSON.stringify(isObject(block.input) ? block.input : {}) });
    } else if (block.type === "tool_result") {
      const raw = block.content;
      const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw : "";
      message.parts.push({ type: "tool_result", callId: str(block.tool_use_id) ?? unsupported("tool_result 缺少 tool_use_id"), protocol: "anthropic", content: text, ...(block.is_error === true ? { isError: true } : {}) });
    } else if (block.type === "thinking" && !block.signature) {
      message.parts.push({ type: "reasoning", text: str(block.thinking) ?? "" });
    } else if (block.type === "thinking" || block.type === "redacted_thinking") {
      message.parts.push({ type: "opaque", protocol: "anthropic", raw: block });
    } else message.parts.push({ type: "native", protocol: "anthropic", kind: "part", raw: block });
    if (isObject(block.cache_control)) message.parts.at(-1)!.cacheControl = block.cache_control;
  }
}

function parseAnthropicRequest(body: JsonObject): CanonicalMessage[] {
  const messages: CanonicalMessage[] = [];
  if (body.system != null) {
    const system = lastMessage(messages, "system")!;
    if (typeof body.system === "string") system.parts.push({ type: "text", text: body.system });
    else if (Array.isArray(body.system)) for (const block of body.system) {
      if (!isObject(block)) unsupported("Anthropic system 内容块必须是对象");
      if (block.type !== "text") { system.parts.push({ type: "native", protocol: "anthropic", kind: "part", raw: block }); continue; }
      system.parts.push({ type: "text", text: str(block.text) ?? "", cacheControl: block.cache_control });
    } else unsupported("Anthropic system 必须是字符串或文本块数组");
  }
  if (!Array.isArray(body.messages)) unsupported("Anthropic messages 必须是数组");
  for (const item of body.messages) {
    if (!isObject(item) || (item.role !== "user" && item.role !== "assistant")) unsupported("Anthropic 消息角色必须是 user 或 assistant");
    parseAnthropicContent(item.content, item.role, messages);
  }
  return messages;
}

const inbound = { chat: parseChatRequest, responses: parseResponsesRequest, anthropic: parseAnthropicRequest };

export function parseInferenceRequest(protocol: Protocol, body: JsonObject, headers?: Headers): CanonicalRequest {
  const ir = inboundIR(protocol, body, headers);
  const max = protocol === "responses" ? num(body.max_output_tokens)
    : protocol === "chat" ? num(body.max_completion_tokens) ?? num(body.max_tokens) : num(body.max_tokens);
  return {
    ...ir, model: str(body.model) ?? unsupported("请求缺少 model"), messages: inbound[protocol](body),
    tools: parseTools(body.tools, protocol), toolChoice: parseToolChoice(body.tool_choice, protocol),
    maxOutputTokens: max, temperature: num(ir.sampling.temperature), topP: num(ir.sampling.topP),
    stop: parseStop(ir.sampling.stop, protocol),
    ...(protocol === "responses" ? {
      previousResponseId: str(body.previous_response_id), conversation: str(body.conversation) ?? str(body.conversation?.id),
    } : {}),
  };
}

function toolResult(part: Extract<CanonicalPart, { type: "tool_result" }>, target: Protocol) {
  if (typeof part.content === "string" || part.protocol === target) return part.content;
  return part.content.map((block) => {
    if (block.type === "text" || block.type === "input_text") return { type: target === "responses" ? "input_text" : "text", text: block.text };
    if (block.type === "document" || block.type === "input_file") return encodeFile(parseFile(block), target);
    if (block.type === "image" && target === "responses") {
      const src = block.source;
      return { type: "input_image", image_url: src.url ?? `data:${src.media_type};base64,${src.data}` };
    }
    if (block.type === "input_image" && target === "anthropic") {
      const image = parseDataUrl(block.image_url);
      return { type: "image", source: image.url ? { type: "url", url: image.url } : { type: "base64", media_type: image.mediaType, data: image.data } };
    }
    return unsupported("目标协议无法表示该工具结果");
  });
}

function encodeResponsesMessages(messages: CanonicalMessage[], source?: string): JsonObject {
  const input: JsonObject[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = message.parts.filter((part): part is Extract<CanonicalPart, { type: "text" }> => part.type === "text").map((part) => part.text).join("");
      if (text) input.push({ role: "system", content: text });
      for (const part of message.parts) if (part.type !== "text") unsupported("system 消息只支持文本");
      continue;
    }
    // Tool items and messages share one ordered Responses input sequence.
    let content: JsonObject[] = [];
    function flush() {
      if (content.length) input.push({ role: message.role, content });
      content = [];
    }
    for (const part of message.parts) {
      if (part.type === "reasoning") {
        flush();
        input.push({ type: "reasoning", summary: [{ type: "summary_text", text: part.text }] });
      } else if (part.type === "text") {
        content.push({ type: message.role === "assistant" ? "output_text" : "input_text", text: part.text });
      } else if (part.type === "image" && message.role === "user") {
        content.push({ type: "input_image", ...(part.detail ? { detail: part.detail } : {}), ...(part.fileId ? { file_id: part.fileId }
          : { image_url: part.url ?? `data:${part.mediaType ?? "application/octet-stream"};base64,${part.data ?? ""}` }) });
      } else if (part.type === "audio") {
        const mime = part.format === "mp3" ? "audio/mpeg" : "audio/" + part.format;
        content.push({ type: "input_audio", audio_url: `data:${mime};base64,${part.data}` });
      } else if (part.type === "file") content.push(encodeFile(part, "responses"));
      else if (part.type === "refusal") content.push({ type: "refusal", refusal: part.text });
      else if (part.type === "native" && part.protocol === "responses") {
        if (part.kind === "item") { flush(); input.push(part.raw); } else content.push(part.raw);
      } else {
        flush();
        if (part.type === "tool_call" && message.role === "assistant") {
          input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: part.arguments });
        } else if (part.type === "tool_result" && message.role === "user") {
          if (part.isError) unsupported("工具错误标记无法转换到 Responses");
          input.push({ type: "function_call_output", call_id: part.callId, output: toolResult(part, "responses") });
        } else if (part.type === "opaque") {
          if (part.protocol !== "responses" || part.source !== source) unsupported("加密或不透明内容只能发送给产生它的上游");
          input.push(part.raw);
        } else unsupported(`${message.role} 消息包含 Responses 不支持的内容`);
      }
    }
    flush();
  }
  return { input };
}

function encodeChatMessages(messages: CanonicalMessage[]): JsonObject[] {
  const result: JsonObject[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = message.parts.map((part) => part.type === "text" ? part.text : unsupported("system 消息只支持文本")).join("");
      if (text) result.push({ role: "system", content: text });
      continue;
    }
    if (message.role === "assistant") {
      let text = "", reasoning = "";
      const toolCalls: JsonObject[] = [];
      for (const part of message.parts) {
        if (part.type === "text" || part.type === "refusal") text += part.text;
        else if (part.type === "reasoning") reasoning += part.text;
        else if (part.type === "tool_call") toolCalls.push({ id: part.id, type: "function", function: { name: part.name, arguments: part.arguments } });
        else unsupported("assistant 消息包含 Chat 不支持的内容");
      }
      const entry: JsonObject = { role: "assistant" };
      if (reasoning) entry.reasoning_content = reasoning;
      if (text || !toolCalls.length) entry.content = text;
      if (toolCalls.length) entry.tool_calls = toolCalls;
      result.push(entry);
      continue;
    }
    const content: JsonObject[] = [];
    let toolMessages = 0;
    for (const part of message.parts) {
      if (part.type === "text") content.push({ type: "text", text: part.text });
      else if (part.type === "file") content.push(encodeFile(part, "chat"));
      else if (part.type === "audio") content.push({ type: "input_audio", input_audio: { data: part.data, format: part.format } });
      else if (part.type === "image" && !part.fileId) content.push({ type: "image_url", image_url: { ...(part.detail ? { detail: part.detail } : {}), url: part.url ?? `data:${part.mediaType ?? "application/octet-stream"};base64,${part.data ?? ""}` } });
      else if (part.type === "tool_result") { if (part.isError) unsupported("工具错误标记无法转换到 Chat"); result.push({ role: "tool", tool_call_id: part.callId, content: toolResult(part, "chat") }); toolMessages++; }
      else unsupported("user 消息包含 Chat 不支持的内容");
    }
    if (content.length) {
      const allText = content.every((part) => part.type === "text");
      result.push({ role: "user", content: allText ? content.map((part) => part.text).join("") : content });
    }
    if (!content.length && !toolMessages) result.push({ role: "user", content: "" });
  }
  return result;
}

function encodeAnthropicMessages(messages: CanonicalMessage[], source?: string): { system: string | JsonObject[]; messages: JsonObject[] } {
  const system: JsonObject[] = [];
  const result: JsonObject[] = [];
  const add = (role: "user" | "assistant", blocks: JsonObject[]) => {
    if (!blocks.length) return;
    const last = result.at(-1);
    if (last?.role === role) (last.content as JsonObject[]).push(...blocks);
    else result.push({ role, content: blocks });
  };
  for (const message of messages) {
    if (message.role === "system") {
      for (const part of message.parts) {
        if (part.type !== "text") unsupported("system 消息只支持文本");
        system.push({ type: "text", text: part.text, ...(part.cacheControl ? { cache_control: part.cacheControl } : {}) });
      }
      continue;
    }
    if (message.role === "assistant") {
      const blocks: JsonObject[] = [];
      for (const part of message.parts) {
        if (part.type === "text" || part.type === "refusal") blocks.push({ type: "text", text: part.text });
        else if (part.type === "reasoning") continue;
        else if (part.type === "tool_call") {
          let input: unknown;
          try { input = JSON.parse(part.arguments || "{}"); } catch { input = unsupported("工具调用参数不是有效 JSON，不能转换为 Anthropic"); }
          blocks.push({ type: "tool_use", id: part.id, name: part.name, input: isObject(input) ? input : {} });
        } else if (part.type === "opaque") {
          if (part.protocol !== "anthropic" || part.source !== source) unsupported("加密或不透明内容只能发送给产生它的上游");
          blocks.push(part.raw);
        } else unsupported("assistant 消息包含 Anthropic 不支持的内容");
        if (part.cacheControl && part.type !== "opaque") blocks.at(-1)!.cache_control = part.cacheControl;
      }
      add("assistant", blocks);
      continue;
    }
    const blocks: JsonObject[] = [];
    for (const part of message.parts) {
      if (part.type === "text") blocks.push({ type: "text", text: part.text });
      else if (part.type === "file") blocks.push(encodeFile(part, "anthropic"));
      else if (part.type === "image") blocks.push({ type: "image", source: part.fileId ? { type: "file", file_id: part.fileId } : part.url
        ? { type: "url", url: part.url } : { type: "base64", media_type: part.mediaType ?? "image/png", data: part.data ?? "" } });
      else if (part.type === "tool_result") blocks.push({ type: "tool_result", tool_use_id: part.callId, content: toolResult(part, "anthropic"), ...(part.isError ? { is_error: true } : {}) });
      else unsupported("user 消息包含 Anthropic 不支持的内容");
      if (part.cacheControl) blocks.at(-1)!.cache_control = part.cacheControl;
    }
    add("user", blocks);
  }
  return { system: system.some((block) => block.cache_control) ? system : system.map((block) => block.text).join("\n\n"), messages: result };
}

interface OutboundOptions {
  maxTokens?: number;
  source?: string;
  policy?: FieldPolicy;
  nativeSession?: boolean;
  history?: CanonicalMessage[];
  continuation?: CanonicalMessage[];
}

function encodeTool(tool: CanonicalTool, target: Protocol) {
  const common = {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
  };
  if (target === "anthropic") return {
    ...common, input_schema: tool.parameters, ...(tool.cacheControl ? { cache_control: tool.cacheControl } : {}),
  };
  const definition = { ...common, parameters: tool.parameters };
  return target === "chat" ? { type: "function", function: definition } : { type: "function", ...definition };
}

function encodeToolChoice(choice: CanonicalToolChoice, target: Protocol) {
  if (target === "anthropic") return typeof choice === "string"
    ? { type: choice === "required" ? "any" : choice } : { type: "tool", name: choice.name };
  if (typeof choice === "string") return choice;
  return target === "chat" ? { type: "function", function: choice } : { type: "function", name: choice.name };
}

export function encodeInferenceRequest(request: CanonicalRequest, target: Protocol, targetModel: string, options: OutboundOptions = {}): JsonObject {
  if (request.source === target) {
    const projected = nativeBody(request, options.policy);
    if (options.nativeSession) return projected;
    const body: JsonObject = { ...projected, model: targetModel };
    const { history = [], continuation = [] } = options;
    if (target === "responses") {
      delete body.previous_response_id;
      delete body.conversation;
      if (history.length || continuation.length) {
        const current = typeof body.input === "string" ? [{ role: "user", content: [{ type: "input_text", text: body.input }] }] : body.input ?? [];
        body.input = [...encodeResponsesMessages(history, options.source).input, ...current,
          ...encodeResponsesMessages(continuation, options.source).input];
      }
    } else {
      if (target === "anthropic") body.max_tokens ??= options.maxTokens ?? 4096;
      if (continuation.length) body.messages = [...body.messages, ...(target === "chat" ? encodeChatMessages(continuation)
        : encodeAnthropicMessages(continuation, options.source).messages)];
    }
    return body;
  }
  if (request.source === "chat" && request.wire.n != null && request.wire.n !== 1) unsupported("跨协议转换只支持 n=1");
  if (request.wire.tool_choice != null && !request.toolChoice) unsupported("目标协议无法表示该工具选择");
  if (request.tools.some((tool) => tool.builtin)) unsupported("目标协议无法执行来源协议的内置工具");
  if (request.wire.prompt && !request.messages.length) unsupported("目标协议无法展开托管提示词");
  const body: JsonObject = { ...outboundFields(request, target, options.policy), model: targetModel, stream: request.stream };
  if (request.tools.length) body.tools = request.tools.map((tool) => encodeTool(tool, target));
  if (request.toolChoice !== undefined) body.tool_choice = encodeToolChoice(request.toolChoice, target);
  if (target === "anthropic" && request.tools.length && typeof request.options.parallel_tool_calls === "boolean") {
    body.tool_choice ??= { type: "auto" };
    if (body.tool_choice.type !== "none") body.tool_choice.disable_parallel_tool_use = !request.options.parallel_tool_calls;
  }
  if (request.source === "anthropic" && typeof request.wire.tool_choice?.disable_parallel_tool_use === "boolean") {
    body.parallel_tool_calls = !request.wire.tool_choice.disable_parallel_tool_use;
  }
  if (target === "responses") {
    if (request.stop !== undefined) unsupported("Responses 协议不支持停止序列转换");
    const encoded = encodeResponsesMessages(request.messages, options.source);
    const instructions: string[] = [];
    while (encoded.input[0]?.role === "system") instructions.push(encoded.input.shift().content);
    if (instructions.length && request.developerInstructions) encoded.input.unshift({ role: "developer", content: instructions.join("\n\n") });
    else if (instructions.length) body.instructions = instructions.join("\n\n");
    body.input = encoded.input;
    if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
  } else if (target === "chat") {
    body.messages = encodeChatMessages(request.messages);
    if (request.maxOutputTokens !== undefined) body.max_completion_tokens = request.maxOutputTokens;
    if (request.stop !== undefined) body.stop = request.stop;
  } else {
    const encoded = encodeAnthropicMessages(request.messages, options.source);
    if (encoded.system) body.system = encoded.system;
    body.messages = encoded.messages;
    body.max_tokens = request.maxOutputTokens ?? options.maxTokens ?? 4096;
    if (request.stop !== undefined) body.stop_sequences = request.stop;
    return body;
  }
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  return body;
}

function readUsage(protocol: Protocol, raw: JsonObject): CanonicalUsage {
  const cachedInputTokens = num(raw.cache_read_input_tokens ?? raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens) ?? 0;
  const cacheWriteTokens = num(raw.cache_creation_input_tokens) ?? 0;
  const reasoningTokens = num(raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens) ?? 0;
  const input = num(raw.input_tokens ?? raw.prompt_tokens) ?? 0;
  return { protocol, raw, cachedInputTokens, cacheWriteTokens, reasoningTokens,
    inputTokens: protocol === "anthropic" ? input + cachedInputTokens + cacheWriteTokens : input,
    outputTokens: num(raw.output_tokens ?? raw.completion_tokens) ?? 0 };
}

function writeUsage(target: Protocol, usage: CanonicalUsage): JsonObject {
  if (target === usage.protocol && usage.raw) return usage.raw;
  const { inputTokens, outputTokens, cachedInputTokens = 0, cacheWriteTokens = 0, reasoningTokens = 0 } = usage;
  if (target === "anthropic") return {
    input_tokens: Math.max(0, inputTokens - cachedInputTokens - cacheWriteTokens), output_tokens: outputTokens,
    cache_read_input_tokens: cachedInputTokens, cache_creation_input_tokens: cacheWriteTokens,
  };
  const input = target === "chat" ? "prompt_tokens" : "input_tokens";
  const output = target === "chat" ? "completion_tokens" : "output_tokens";
  return { [input]: inputTokens, [output]: outputTokens, total_tokens: inputTokens + outputTokens,
    [input + "_details"]: { cached_tokens: cachedInputTokens }, [output + "_details"]: { reasoning_tokens: reasoningTokens } };
}

function anthropicFinish(reason: unknown): CanonicalResponse["finishReason"] {
  if (reason === "refusal" || reason === "pause_turn" || reason === "stop_sequence") return reason;
  return reason === "max_tokens" || reason === "model_context_window_exceeded" ? "length" : reason === "tool_use" ? "tool_calls" : "stop";
}

function anthropicStop(reason: CanonicalResponse["finishReason"]) {
  if (reason === "pause_turn" || reason === "refusal" || reason === "stop_sequence") return reason;
  return reason === "length" ? "max_tokens" : reason === "tool_calls" ? "tool_use" : reason === "content_filter" ? "refusal" : "end_turn";
}

function finishFromResponses(response: JsonObject): CanonicalResponse["finishReason"] {
  if (response.status === "incomplete" && isObject(response.incomplete_details) && response.incomplete_details.reason === "max_output_tokens") return "length";
  if (response.status === "incomplete" && isObject(response.incomplete_details) && /content_filter/.test(String(response.incomplete_details.reason))) return "content_filter";
  return "stop";
}

function parseResponsesResponse(body: JsonObject, source?: string): CanonicalResponse {
  if (isObject(body.error)) unsupported("上游响应包含错误");
  if (body.status === "failed" || body.status === "cancelled") unsupported("上游响应未成功完成");
  const parts: CanonicalPart[] = [];
  for (const item of Array.isArray(body.output) ? body.output : []) {
    if (!isObject(item)) continue;
    if (item.type === "message") {
      for (const content of Array.isArray(item.content) ? item.content : []) {
        if (!isObject(content)) continue;
        if (content.type === "output_text" || content.type === "text") parts.push({ type: "text", text: str(content.text) ?? "" });
        else if (content.type === "refusal") parts.push({ type: "refusal", text: str(content.refusal) ?? "" });
        else if (content.type === "reasoning_text") parts.push({ type: "reasoning", text: str(content.text) ?? "" });
        else parts.push({ type: "native", protocol: "responses", kind: "part", raw: content });
      }
    } else if (item.type === "function_call") {
      parts.push({ type: "tool_call", id: str(item.call_id) ?? str(item.id) ?? "call", name: str(item.name) ?? unsupported("function_call 缺少 name"), arguments: str(item.arguments) ?? "" });
    } else if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary) ? item.summary.flatMap((entry) => isObject(entry) && typeof entry.text === "string" ? [entry.text] : []).join("") : "";
      if (summary && item.encrypted_content === undefined) parts.push({ type: "reasoning", text: summary });
      if (item.encrypted_content !== undefined) parts.push({ type: "opaque", protocol: "responses", raw: item, ...(source ? { source } : {}) });
    } else parts.push({ type: "native", protocol: "responses", kind: "item", raw: item });
  }
  const usage = isObject(body.usage) ? body.usage : {};
  const hasTools = parts.some((part) => part.type === "tool_call");
  const finishReason = finishFromResponses(body);
  return { parts, finishReason: finishReason === "stop" && hasTools ? "tool_calls" : finishReason,
    usage: readUsage("responses", usage) };
}

function parseChatResponse(body: JsonObject): CanonicalResponse {
  if (isObject(body.error)) unsupported("上游响应包含错误");
  if (!Array.isArray(body.choices) || !body.choices.length) unsupported("Chat 响应缺少 choices");
  const choice = body.choices[0];
  if (!isObject(choice)) unsupported("Chat 响应 choice 无效");
  const message = isObject(choice.message) ? choice.message : {};
  const parts: CanonicalPart[] = [];
  if (message.audio) parts.push({ type: "native", protocol: "chat", kind: "message", raw: message.audio });
  if (typeof message.content === "string" && message.content) parts.push({ type: "text", text: message.content });
  else if (Array.isArray(message.content)) for (const part of message.content) {
    if (isObject(part) && part.type === "text" && typeof part.text === "string") parts.push({ type: "text", text: part.text });
    else if (isObject(part) && part.type === "refusal" && typeof part.refusal === "string") parts.push({ type: "refusal", text: part.refusal });
    else if (isObject(part)) parts.push({ type: "native", protocol: "chat", kind: "part", raw: part });
  }
  if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
    if (isObject(call) && call.type === "custom") { parts.push({ type: "native", protocol: "chat", kind: "message", raw: call }); continue; }
    if (!isObject(call) || !isObject(call.function)) unsupported("Chat 工具调用格式不支持转换");
    parts.push({ type: "tool_call", id: str(call.id) ?? "call", name: str(call.function.name) ?? unsupported("Chat 工具调用缺少名称"), arguments: str(call.function.arguments) ?? "{}" });
  }
  if (typeof message.refusal === "string" && message.refusal) parts.push({ type: "refusal", text: message.refusal });
  if (message.reasoning_content !== undefined || message.reasoning !== undefined) {
    const text = str(message.reasoning_content) ?? str(message.reasoning);
    if (text) parts.push({ type: "reasoning", text });
  }
  const reason = choice.finish_reason;
  const finishReason: CanonicalResponse["finishReason"] = reason === "length" ? "length" : reason === "tool_calls" || reason === "function_call" ? "tool_calls"
    : reason === "content_filter" ? "content_filter" : "stop";
  const usage = isObject(body.usage) ? body.usage : {};
  return { parts, finishReason, usage: readUsage("chat", usage) };
}

function parseAnthropicResponse(body: JsonObject, source?: string): CanonicalResponse {
  if (body.type === "error" || isObject(body.error)) unsupported("上游响应包含错误");
  const parts: CanonicalPart[] = [];
  for (const block of Array.isArray(body.content) ? body.content : []) {
    if (!isObject(block)) unsupported("Anthropic 响应内容块无效");
    if (block.type === "text") parts.push({ type: "text", text: str(block.text) ?? "" });
    else if (block.type === "tool_use") parts.push({ type: "tool_call", id: str(block.id) ?? "call", name: str(block.name) ?? unsupported("tool_use 缺少名称"),
      arguments: JSON.stringify(isObject(block.input) ? block.input : {}) });
    else if (block.type === "thinking") {
      if (typeof block.signature === "string" && block.signature) parts.push({ type: "opaque", protocol: "anthropic", raw: block, ...(source ? { source } : {}) });
      else parts.push({ type: "reasoning", text: str(block.thinking) ?? "" });
    }
    else if (block.type === "redacted_thinking") parts.push({ type: "opaque", protocol: "anthropic", raw: block, ...(source ? { source } : {}) });
    else parts.push({ type: "native", protocol: "anthropic", kind: "part", raw: block });
  }
  return { parts, finishReason: anthropicFinish(body.stop_reason), usage: readUsage("anthropic", body.usage ?? {}) };
}

export function parseInferenceResponse(protocol: Protocol, body: JsonObject, source?: string): CanonicalResponse {
  const response = protocol === "responses" ? parseResponsesResponse(body, source)
    : protocol === "chat" ? parseChatResponse(body) : parseAnthropicResponse(body, source);
  const output = protocol === "responses" ? body.output : protocol === "chat" ? body.choices.map((choice: JsonObject) => choice?.message) : [body];
  return { ...response, id: str(body.id), model: str(body.model), output: itemsOf(protocol, output), native: { protocol, body } };
}

export function publicParts(parts: CanonicalPart[], target: Protocol) {
  for (const part of parts) {
    if (part.type === "native" && part.protocol !== target) unsupported("目标协议无法表示上游专用输出项");
    if (part.type === "opaque" && part.protocol !== target && !part.source) unsupported("上游返回的加密或不透明内容无法转换到公开协议");
    if (part.type === "image" || part.type === "tool_result") unsupported("上游返回了无法作为公开响应输出的内容");
  }
  return parts.flatMap((part): CanonicalPart[] => {
    if (part.type !== "opaque" || part.protocol === target) return [part];
    const text = str(part.raw.thinking) ?? (Array.isArray(part.raw.summary) ? part.raw.summary.map((entry: JsonObject) => entry.text ?? "").join("") : "");
    return text ? [{ type: "reasoning", text }] : [];
  });
}

export function encodeInferenceResponse(protocol: Protocol, response: CanonicalResponse, publicModel: string, id: string, created: number): JsonObject {
  if (response.native?.protocol === protocol) {
    const body: JsonObject = { ...response.native.body, id, model: publicModel };
    if (protocol === "responses") {
      delete body.previous_response_id;
      delete body.conversation;
    }
    return body;
  }
  const parts = publicParts(response.parts, protocol);
  const usage = writeUsage(protocol, response.usage);
  const reason = response.finishReason;
  if (protocol === "chat") {
    const message: JsonObject = { role: "assistant", content: null };
    for (const part of parts) {
      if (part.type === "text") message.content = (message.content ?? "") + part.text;
      if (part.type === "reasoning") message.reasoning_content = (message.reasoning_content ?? "") + part.text;
      if (part.type === "refusal") message.refusal = (message.refusal ?? "") + part.text;
      if (part.type === "tool_call") (message.tool_calls ??= []).push({ id: part.id, type: "function", function: { name: part.name, arguments: part.arguments } });
    }
    return { id, object: "chat.completion", created, model: publicModel, choices: [{ index: 0, message, finish_reason: mapReasonForChat(reason), logprobs: null }], usage };
  }
  const output: JsonObject[] = [];
  for (const part of parts) {
    if (part.type === "opaque" || part.type === "native") { output.push(part.raw); continue; }
    if (protocol === "responses") {
      const itemId = `${id}_${output.length}`;
      if (part.type === "text" || part.type === "refusal") output.push({ id: itemId, type: "message", role: "assistant", status: "completed",
        content: [part.type === "refusal" ? { type: "refusal", refusal: part.text } : { type: "output_text", text: part.text, annotations: [] }] });
      if (part.type === "reasoning") output.push({ id: itemId, type: "reasoning", summary: [{ type: "summary_text", text: part.text }] });
      if (part.type === "tool_call") output.push({ id: part.id, type: "function_call", status: "completed", call_id: part.id, name: part.name, arguments: part.arguments });
    } else {
      if (part.type === "text" || part.type === "refusal") output.push({ type: "text", text: part.text });
      if (part.type === "reasoning") output.push({ type: "thinking", thinking: part.text });
      if (part.type === "tool_call") {
        let input: unknown;
        try { input = JSON.parse(part.arguments || "{}"); } catch { input = unsupported("上游工具参数不是有效 JSON"); }
        output.push({ type: "tool_use", id: part.id, name: part.name, input });
      }
    }
  }
  if (protocol === "anthropic") return { id, type: "message", role: "assistant", model: publicModel, content: output,
    stop_reason: anthropicStop(reason), stop_sequence: null, usage };
  const incomplete = reason === "length" || reason === "content_filter";
  return { id, object: "response", created_at: created, status: incomplete ? "incomplete" : "completed",
    ...(incomplete ? { incomplete_details: { reason: reason === "length" ? "max_output_tokens" : "content_filter" } } : {}),
    model: publicModel, output, parallel_tool_calls: true, tool_choice: "auto", tools: [], usage };
}

// ---------- Streaming ----------

export interface SseEvent { event?: string; data: string }

function parseSseFrame(frame: SseFrame): SseEvent | undefined {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of frame.block.split(/\r?\n/)) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  return data.length ? { ...(event ? { event } : {}), data: data.join("\n") } : undefined;
}

async function* readSse(body: ReadableStream<Uint8Array>, capture?: (frame: SseEvent) => void): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const parser = createSseParser();
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { completed = true; break; }
      for (const frame of parser.push(value)) {
        const event = parseSseFrame(frame);
        if (event) { capture?.(event); yield event; }
      }
    }
    for (const frame of parser.flush()) {
      const event = parseSseFrame(frame);
      if (event) { capture?.(event); yield event; }
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function mapChatFinish(reason: unknown): CanonicalResponse["finishReason"] {
  return reason === "length" ? "length" : reason === "tool_calls" || reason === "function_call" ? "tool_calls"
    : reason === "content_filter" ? "content_filter" : "stop";
}

async function* chatStream(frames: AsyncGenerator<SseEvent>): AsyncGenerator<CanonicalStreamEvent> {
  let finish: CanonicalResponse["finishReason"] | undefined, started = false;
  for await (const event of frames) {
    if (event.data === "[DONE]") { yield { type: "finish", reason: finish ?? "stop" }; return; }
    let chunk: JsonObject;
    try { chunk = JSON.parse(event.data); } catch { throw new TranslationError("Chat 流返回了无效 JSON"); }
    if (!started) { started = true; yield { type: "start", id: chunk.id, model: chunk.model }; }
    if (isObject(chunk.error)) { yield { type: "error", message: str(chunk.error.message) ?? "上游错误" }; return; }
    const usage = isObject(chunk.usage) ? chunk.usage : undefined;
    if (usage) yield { type: "usage", ...readUsage("chat", usage) };
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (!isObject(choice)) continue;
    const delta = isObject(choice.delta) ? choice.delta : {};
    if (typeof delta.content === "string" && delta.content) yield { type: "text", text: delta.content };
    if (delta.refusal) yield { type: "refusal", text: delta.refusal };
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) yield { type: "reasoning", text: delta.reasoning_content };
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        if (!isObject(call)) continue;
        const index = num(call.index) ?? 0;
        const fn = isObject(call.function) ? call.function : {};
        if (typeof call.id === "string" || typeof fn.name === "string") {
          yield { type: "tool_start", index, id: str(call.id) ?? `call_${index}`, name: str(fn.name) ?? "" };
        }
        if (typeof fn.arguments === "string" && fn.arguments) yield { type: "tool_args", index, delta: fn.arguments };
      }
    }
    if (typeof choice.finish_reason === "string") finish = mapChatFinish(choice.finish_reason);
  }
  if (!finish) unsupported("Chat 流在结束原因之前中断");
  yield { type: "finish", reason: finish };
}

async function* responsesStream(frames: AsyncGenerator<SseEvent>, source?: string): AsyncGenerator<CanonicalStreamEvent> {
  const tools = new Map<number, number>();
  let nextTool = 0, finished = false;
  for await (const event of frames) {
    let data: JsonObject;
    try { data = JSON.parse(event.data); } catch { unsupported("上游流返回了无效 JSON"); }
    const type = str(data.type) ?? event.event;
    if (type === "response.created") { yield { type: "start", id: data.response?.id, model: data.response?.model }; continue; }
    if (type === "response.output_item.done") { yield { type: "item_end", index: data.output_index, item: data.item }; continue; }
    if (type === "response.output_text.delta") { if (typeof data.delta === "string") yield { type: "text", text: data.delta }; continue; }
    if (type === "response.refusal.delta") { if (typeof data.delta === "string") yield { type: "refusal", text: data.delta }; continue; }
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
      if (typeof data.delta === "string") yield { type: "reasoning", text: data.delta }; continue;
    }
    if (type === "response.output_item.added") {
      const item = isObject(data.item) ? data.item : {};
      yield { type: "item_start", index: data.output_index, item };
      if (item.type === "function_call") {
        const upstreamIndex = num(data.output_index) ?? 0;
        const index = nextTool++;
        tools.set(upstreamIndex, index);
        yield { type: "tool_start", index, id: str(item.call_id) ?? str(item.id) ?? `call_${index}`, name: str(item.name) ?? "" };
        if (typeof item.arguments === "string" && item.arguments) yield { type: "tool_args", index, delta: item.arguments };
      }
      continue;
    }
    if (type === "response.function_call_arguments.delta") {
      const upstreamIndex = num(data.output_index) ?? 0;
      if (typeof data.delta === "string") yield { type: "tool_args", index: tools.get(upstreamIndex) ?? upstreamIndex, delta: data.delta };
      continue;
    }
    if (type === "response.completed" || type === "response.incomplete") {
      const response = isObject(data.response) ? data.response : {};
      const responseObj = parseInferenceResponse("responses", { ...response, status: type === "response.incomplete" ? "incomplete" : response.status ?? "completed" }, source);
      if (responseObj.parts.length) yield { type: "snapshot", response: responseObj };
      yield { type: "usage", ...responseObj.usage };
      if (!finished) { finished = true; yield { type: "finish", reason: responseObj.finishReason }; }
      return;
    }
    if (type === "response.failed" || type === "response.cancelled" || type === "error") {
      const response = isObject(data.response) ? data.response : {};
      const error = isObject(data.error) ? data.error : isObject(response.error) ? response.error : isObject(response) ? data : {};
      yield { type: "error", message: str(error.message) ?? str(data.message) ?? "上游响应失败" }; return;
    }
  }
  if (!finished) unsupported("Responses 流在完成事件之前中断");
}

async function* anthropicStream(frames: AsyncGenerator<SseEvent>, source?: string): AsyncGenerator<CanonicalStreamEvent> {
  const tools = new Map<number, number>();
  let nextTool = 0;
  let reason: CanonicalResponse["finishReason"] = "stop";
  const blocks: JsonObject[] = [];
  let message: JsonObject = {};
  let usage: JsonObject = {};
  for await (const event of frames) {
    let data: JsonObject;
    try { data = JSON.parse(event.data); } catch { unsupported("上游流返回了无效 JSON"); }
    const type = str(data.type) ?? event.event;
    if (type === "ping") { yield { type: "ping" }; continue; }
    if (type === "message_start") {
      message = data.message ?? {};
      usage = message.usage ?? {};
      yield { type: "start", id: message.id, model: message.model };
      yield { type: "usage", ...readUsage("anthropic", usage) };
      continue;
    }
    if (type === "content_block_stop") {
      yield { type: "item_end", index: data.index, item: blocks[data.index] };
      continue;
    }
    if (type === "content_block_start") {
      const block = isObject(data.content_block) ? data.content_block : {};
      if (!Number.isSafeInteger(data.index) || data.index < 0 || data.index > 65535) unsupported("无效的内容块索引");
      blocks[data.index] = block;
      yield { type: "item_start", index: data.index, item: { ...block } };
      if (block.type === "tool_use") {
        const index = nextTool++;
        tools.set(num(data.index) ?? 0, index);
        yield { type: "tool_start", index, id: str(block.id) ?? `call_${index}`, name: str(block.name) ?? "" };
      } else if (block.type === "thinking") {
        if (typeof block.thinking === "string" && block.thinking) yield { type: "reasoning", text: block.thinking };
      } else if (block.type === "text" && block.text) yield { type: "text", text: block.text };
      continue;
    }
    if (type === "content_block_delta") {
      const delta = isObject(data.delta) ? data.delta : {};
      if (Number.isSafeInteger(data.index) && data.index >= 0 && data.index <= 65535 && delta.type === "text_delta") {
        blocks[data.index] ??= { type: "text", text: "" };
      }
      const block = blocks[data.index];
      if (block) {
        if (delta.type === "text_delta") block.text = (block.text ?? "") + delta.text;
        if (delta.type === "thinking_delta") block.thinking = (block.thinking ?? "") + delta.thinking;
        if (delta.type === "signature_delta") block.signature = (block.signature ?? "") + delta.signature;
        if (delta.type === "input_json_delta") block.partial = (block.partial ?? "") + delta.partial_json;
      }
      if (delta.type === "text_delta" && typeof delta.text === "string") yield { type: "text", text: delta.text };
      else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") yield { type: "tool_args", index: tools.get(num(data.index) ?? 0) ?? 0, delta: delta.partial_json };
      else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") yield { type: "reasoning", text: delta.thinking };
      else if (delta.type === "signature_delta") yield { type: "signature", index: data.index, delta: delta.signature };
      continue;
    }
    if (type === "message_delta") {
      const delta = isObject(data.delta) ? data.delta : {};
      Object.assign(usage, data.usage);
      Object.assign(message, delta);
      if (delta.stop_reason) reason = anthropicFinish(delta.stop_reason);
      yield { type: "usage", ...readUsage("anthropic", usage) };
      continue;
    }
    if (type === "message_stop") {
      for (const block of blocks) if (block?.partial) {
        try { block.input = JSON.parse(block.partial); } catch { unsupported("工具参数不是有效 JSON"); }
        delete block.partial;
      }
      if (blocks.length) yield { type: "snapshot", response: parseInferenceResponse("anthropic", {
        ...message, role: "assistant", content: blocks.filter(Boolean), usage,
      }, source) };
      yield { type: "finish", reason };
      return;
    }
    if (type === "error") {
      const error = isObject(data.error) ? data.error : {};
      yield { type: "error", message: str(error.message) ?? "上游错误" }; return;
    }
  }
  unsupported("Anthropic 流在 message_stop 之前中断");
}

export function streamEvents(protocol: Protocol, body: ReadableStream<Uint8Array>, source?: string, capture?: (frame: SseEvent) => void): AsyncGenerator<CanonicalStreamEvent> {
  const frames = readSse(body, capture);
  return { responses: responsesStream, chat: chatStream, anthropic: anthropicStream }[protocol](frames, source);
}

export function nativeStream(protocol: Protocol, frames: SseEvent[], model: string, id: string) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const frame = frames[index++];
      if (!frame) { controller.close(); return; }
      if (frame.data === "[DONE]") { controller.enqueue(sse(frame.event, frame.data)); return; }
      const data = JSON.parse(frame.data);
      const envelope = protocol === "chat" ? data : protocol === "responses" ? data.response : data.message;
      if (isObject(envelope)) {
        envelope.model = model;
        envelope.id = id;
        delete envelope.previous_response_id;
        delete envelope.conversation;
      }
      if (data.response_id) data.response_id = id;
      controller.enqueue(sse(frame.event, data));
    },
  });
}

const encoder = new TextEncoder();
function sse(event: string | undefined, data: JsonObject | string) {
  return encoder.encode(`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
}

function mapReasonForChat(reason: CanonicalResponse["finishReason"]) {
  return reason === "length" ? "length" : reason === "tool_calls" ? "tool_calls" : reason === "content_filter" ? "content_filter" : "stop";
}

function encodeResponsesStream(events: AsyncGenerator<CanonicalStreamEvent>, publicModel: string, id: string, created: number): ReadableStream<Uint8Array> {
  const usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  const output: JsonObject[] = [];
  const tools = new Map<number, number>();
  let sequence = 0, chars = 0, current = -1;
  const envelope = (status: string) => ({ id, object: "response", created_at: created, status, model: publicModel, output, usage: writeUsage("responses", usage) });
  const frame = (type: string, fields: JsonObject) => sse(type, { type, sequence_number: sequence++, ...fields });
  function closeItem(controller: ReadableStreamDefaultController<Uint8Array>, index: number) {
    const item = output[index];
    if (!item || item.status === "completed") return;
    const ref = { item_id: item.id, output_index: index };
    if (item.type === "message") {
      const part = item.content[0];
      const key = part.type === "refusal" ? "refusal" : "text";
      controller.enqueue(frame("response." + part.type + ".done", { ...ref, content_index: 0, [key]: part[key] }));
      controller.enqueue(frame("response.content_part.done", { ...ref, content_index: 0, part }));
    } else if (item.type === "reasoning") {
      controller.enqueue(frame("response.reasoning_summary_text.done", { ...ref, summary_index: 0, text: item.summary[0].text }));
      controller.enqueue(frame("response.reasoning_summary_part.done", { ...ref, summary_index: 0, part: item.summary[0] }));
    } else controller.enqueue(frame("response.function_call_arguments.done", { ...ref, arguments: item.arguments, name: item.name }));
    item.status = "completed";
    controller.enqueue(frame("response.output_item.done", { output_index: index, item }));
  }
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(frame("response.created", { response: envelope("in_progress") })); },
    async pull(controller) {
      for (;;) {
        const next = await events.next();
        if (next.done) { controller.close(); return; }
        const event = next.value;
        if ("text" in event) chars += event.text.length;
        if (event.type === "tool_args") chars += event.delta.length;
        if (chars > SSE_EVENT_LIMIT || event.type === "error") {
          controller.enqueue(frame("error", { code: "translation_error", message: event.type === "error" ? event.message : "上游流输出超过大小限制" }));
          controller.close();
          await events.return(undefined);
          return;
        }
        if (event.type === "usage") { Object.assign(usage, event); continue; }
        if (event.type === "finish") {
          output.forEach((_, index) => closeItem(controller, index));
          const incomplete = event.reason === "length" || event.reason === "content_filter";
          const status = incomplete ? "incomplete" : "completed";
          const response = { ...envelope(status), ...(incomplete ? { incomplete_details: { reason: event.reason === "length" ? "max_output_tokens" : "content_filter" } } : {}) };
          controller.enqueue(frame("response." + status, { response }));
          controller.close();
          await events.return(undefined);
          return;
        }
        if (event.type === "tool_start") {
          closeItem(controller, current);
          current = -1;
          const index = output.length;
          tools.set(event.index, index);
          const item = { id: event.id, type: "function_call", status: "in_progress", call_id: event.id, name: event.name, arguments: "" };
          output.push(item);
          controller.enqueue(frame("response.output_item.added", { output_index: index, item }));
          return;
        }
        if (event.type === "tool_args") {
          const index = tools.get(event.index);
          if (index === undefined) unsupported("工具参数缺少对应调用");
          const item = output[index];
          item.arguments += event.delta;
          controller.enqueue(frame("response.function_call_arguments.delta", { item_id: item.id, output_index: index, delta: event.delta }));
          return;
        }
        if (event.type !== "text" && event.type !== "refusal" && event.type !== "reasoning") continue;
        const reasoning = event.type === "reasoning";
        const type = reasoning ? "summary_text" : event.type === "refusal" ? "refusal" : "output_text";
        const key = type === "refusal" ? "refusal" : "text";
        const group = reasoning ? "summary" : "content";
        const position = reasoning ? { summary_index: 0 } : { content_index: 0 };
        if (output[current]?.[group]?.[0]?.type !== type) {
          closeItem(controller, current);
          current = output.length;
          const item: JsonObject = { id: id + "_" + current, status: "in_progress", [group]: [],
            ...(reasoning ? { type: "reasoning" } : { type: "message", role: "assistant" }) };
          output.push(item);
          controller.enqueue(frame("response.output_item.added", { output_index: current, item }));
          const part = { type, [key]: "", ...(type === "output_text" ? { annotations: [] } : {}) };
          item[group].push(part);
          controller.enqueue(frame(reasoning ? "response.reasoning_summary_part.added" : "response.content_part.added",
            { item_id: item.id, output_index: current, ...position, part }));
        }
        const item = output[current];
        item[group][0][key] += event.text;
        controller.enqueue(frame(reasoning ? "response.reasoning_summary_text.delta" : "response." + type + ".delta",
          { item_id: item.id, output_index: current, ...position, delta: event.text }));
        return;
      }
    },
    async cancel() { await events.return(undefined); },
  });
}

function encodeChatStream(events: AsyncGenerator<CanonicalStreamEvent>, publicModel: string, id: string, created: number): ReadableStream<Uint8Array> {
  const chunk = (delta: JsonObject, finishReason: string | null = null) => sse(undefined, { id, object: "chat.completion.chunk", created, model: publicModel,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }] });
  const toolIndexes = new Map<number, number>();
  let nextTool = 0, started = false, closed = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next = await events.next();
      while (!next.done && ["start", "item_start", "item_end", "snapshot", "signature", "ping"].includes(next.value.type)) next = await events.next();
      if (next.done) { if (!closed) { controller.enqueue(sse(undefined, "[DONE]")); closed = true; controller.close(); } return; }
      const event = next.value;
      if (!started) { started = true; controller.enqueue(chunk({ role: "assistant", content: "" })); }
      if (event.type === "refusal") controller.enqueue(chunk({ refusal: event.text }));
      else if (event.type === "text") controller.enqueue(chunk({ content: event.text }));
      else if (event.type === "reasoning") controller.enqueue(chunk({ reasoning_content: event.text }));
      else if (event.type === "tool_start") {
        const index = nextTool++;
        toolIndexes.set(event.index, index);
        controller.enqueue(chunk({ tool_calls: [{ index, id: event.id, type: "function", function: { name: event.name, arguments: "" } }] }));
      } else if (event.type === "tool_args") {
        const index = toolIndexes.get(event.index) ?? event.index;
        controller.enqueue(chunk({ tool_calls: [{ index, function: { arguments: event.delta } }] }));
      } else if (event.type === "usage") {
        controller.enqueue(sse(undefined, { id, object: "chat.completion.chunk", created, model: publicModel, choices: [],
          usage: writeUsage("chat", { inputTokens: 0, outputTokens: 0, ...event }) }));
      } else if (event.type === "finish") {
        controller.enqueue(chunk({}, mapReasonForChat(event.reason)));
        closed = true;
        controller.enqueue(sse(undefined, "[DONE]"));
        controller.close();
      } else if (event.type === "error") {
        controller.enqueue(sse(undefined, { error: { message: event.message, type: "translation_error" } }));
        controller.close();
      }
    },
    async cancel() { await events.return(undefined); },
  });
}

function encodeAnthropicStream(events: AsyncGenerator<CanonicalStreamEvent>, publicModel: string, id: string): ReadableStream<Uint8Array> {
  let initialized = false, blockIndex = -1, current: { kind: "text" | "tool" | "thinking"; index?: number } | undefined;
  let closed = false;
  const usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  const emitStart = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (initialized) return; initialized = true;
    controller.enqueue(sse("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", model: publicModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } }));
  };
  const closeBlock = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (!current) return;
    controller.enqueue(sse("content_block_stop", { type: "content_block_stop", index: blockIndex }));
    current = undefined;
  };
  return new ReadableStream<Uint8Array>({
    start(controller) { emitStart(controller); },
    async pull(controller) {
      for (;;) {
        const next = await events.next();
        if (next.done) { if (!closed) { closeBlock(controller); controller.close(); } return; }
        const event = next.value;
        if (event.type === "text" || event.type === "refusal") {
          if (current?.kind !== "text") { closeBlock(controller); blockIndex++; current = { kind: "text" }; controller.enqueue(sse("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } })); }
          controller.enqueue(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: event.text } }));
          return;
        }
        if (event.type === "reasoning") {
          if (current?.kind !== "thinking") { closeBlock(controller); blockIndex++; current = { kind: "thinking" }; controller.enqueue(sse("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "thinking", thinking: "" } })); }
          controller.enqueue(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking: event.text } }));
          return;
        }
        if (event.type === "tool_start") {
          closeBlock(controller); blockIndex++; current = { kind: "tool", index: event.index };
          controller.enqueue(sse("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "tool_use", id: event.id, name: event.name, input: {} } }));
          return;
        }
        if (event.type === "tool_args") {
          if (current?.kind === "tool" && current.index === event.index) {
            controller.enqueue(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: event.delta } }));
            return;
          }
          continue;
        }
        if (event.type === "usage") {
          Object.assign(usage, event);
          continue;
        }
        if (event.type === "finish") {
          closeBlock(controller);
          const stop = anthropicStop(event.reason);
          controller.enqueue(sse("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: writeUsage("anthropic", usage) }));
          controller.enqueue(sse("message_stop", { type: "message_stop" }));
          closed = true; controller.close();
          return;
        }
        if (event.type === "error") {
          controller.enqueue(sse("error", { type: "error", error: { type: "api_error", message: event.message } }));
          closed = true; controller.close();
          return;
        }
      }
    },
    async cancel() { await events.return(undefined); },
  });
}

export function encodeStream(protocol: Protocol, events: AsyncGenerator<CanonicalStreamEvent>, publicModel: string, id: string, created: number): ReadableStream<Uint8Array> {
  if (protocol === "responses") return encodeResponsesStream(events, publicModel, id, created);
  if (protocol === "chat") return encodeChatStream(events, publicModel, id, created);
  return encodeAnthropicStream(events, publicModel, id);
}

export async function collectStreamResponse(events: AsyncGenerator<CanonicalStreamEvent>, parts: CanonicalPart[] = [], limit = SSE_EVENT_LIMIT):
  Promise<{ response?: CanonicalResponse; error?: string }> {
  const usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  const tools = new Map<number, Extract<CanonicalPart, { type: "tool_call" }>>();
  let snapshot: CanonicalResponse | undefined;
  let id: string | undefined, model: string | undefined, chars = 0;
  const completed = new Map<number, JsonObject>();
  for await (const event of events) {
    if (event.type === "start") { id = event.id; model = event.model; }
    if (event.type === "text" || event.type === "reasoning" || event.type === "refusal") {
      chars += event.text.length;
      const last = parts.at(-1);
      if (last?.type === event.type) last.text += event.text;
      else if (event.text) parts.push({ type: event.type, text: event.text });
    } else if (event.type === "tool_start") {
      const tool: Extract<CanonicalPart, { type: "tool_call" }> = { type: "tool_call", id: event.id, name: event.name, arguments: "" };
      parts.push(tool);
      tools.set(event.index, tool);
    } else if (event.type === "tool_args") {
      const tool = tools.get(event.index);
      if (!tool) unsupported("工具参数缺少对应调用");
      chars += event.delta.length;
      tool.arguments += event.delta;
    } else if (event.type === "usage") {
      const { type, ...update } = event;
      Object.assign(usage, update);
    } else if (event.type === "snapshot") snapshot = event.response;
    else if (event.type === "item_end" && event.item) completed.set(event.index, event.item);
    else if (event.type === "finish") {
      if (snapshot) return { response: { ...snapshot, finishReason: event.reason } };
      return { response: { id, model, parts, finishReason: event.reason, usage,
        ...(usage.protocol && completed.size ? { output: itemsOf(usage.protocol, [...completed.values()]) } : {}) } };
    } else if (event.type === "error") return { error: event.message };
    if (chars > limit) unsupported("上游流输出超过大小限制");
  }
  unsupported("上游流在结束前中断");
}

export function modelSupportsTools(protocol: Protocol) { return protocol === "responses" || protocol === "chat" || protocol === "anthropic"; }
