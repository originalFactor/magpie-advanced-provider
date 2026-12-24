import type { JsonObject, Protocol } from "./types.ts";
import { createSseParser, SSE_EVENT_LIMIT, type SseFrame } from "./sse.ts";

export class TranslationError extends Error {
  constructor(message: string) { super(message); this.name = "TranslationError"; }
}

export type CanonicalPart =
  | { type: "text"; text: string }
  | { type: "image"; url?: string; data?: string; mediaType?: string }
  | { type: "tool_call"; id: string; name: string; arguments: string }
  | { type: "tool_result"; callId: string; content: string; isError?: boolean }
  | { type: "reasoning"; text: string }
  | { type: "opaque"; protocol: Protocol; raw: JsonObject; source?: string };

export interface CanonicalMessage {
  role: "system" | "user" | "assistant";
  parts: CanonicalPart[];
}

export interface CanonicalTool {
  name: string;
  description?: string;
  parameters: JsonObject;
}

export type CanonicalToolChoice = "auto" | "none" | "required" | { name: string };

export interface CanonicalRequest {
  source: Protocol;
  model: string;
  messages: CanonicalMessage[];
  tools: CanonicalTool[];
  toolChoice?: CanonicalToolChoice;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  stream: boolean;
  extras: JsonObject;
  previousResponseId?: string;
  conversation?: string;
}

export interface CanonicalUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface CanonicalResponse {
  parts: CanonicalPart[];
  finishReason: "stop" | "length" | "tool_calls" | "content_filter";
  usage: CanonicalUsage;
}

export type CanonicalStreamEvent =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_args"; index: number; delta: string }
  | { type: "usage"; inputTokens?: number; outputTokens?: number }
  | { type: "finish"; reason: CanonicalResponse["finishReason"] }
  | { type: "error"; message: string };

const isObject = (value: unknown): value is JsonObject => !!value && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown) => typeof value === "string" ? value : undefined;
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const unsupported: (message: string) => never = (message) => { throw new TranslationError(message); };

function rejectUnknown(source: JsonObject, allowed: Set<string>, protocol: Protocol) {
  for (const key of Object.keys(source)) {
    if (!allowed.has(key)) unsupported(`${protocol} 请求字段 ${key} 不支持接管调度`);
  }
}

function parseDataUrl(url: string): { data?: string; mediaType?: string; url?: string } {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (!match) return { url };
  return { mediaType: match[1] ?? "application/octet-stream", data: match[3] ?? "" };
}

function parseImageUrl(value: unknown): CanonicalPart {
  if (typeof value === "string") return { type: "image", ...parseDataUrl(value) };
  if (isObject(value) && typeof value.url === "string") return { type: "image", ...parseDataUrl(value.url) };
  return unsupported("图像输入格式不支持转换");
}

function pushPart(message: CanonicalMessage | undefined, part: CanonicalPart, messages: CanonicalMessage[]) {
  if (!message) unsupported("消息内容缺少角色");
  message.parts.push(part);
  return message;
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
        content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "") });
      continue;
    }
    if (type === "reasoning" || item.encrypted_content !== undefined) {
      const message = lastMessage(messages, "assistant")!;
      message.parts.push({ type: "opaque", protocol: "responses", raw: item });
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
      if (partType === "input_text" || partType === "output_text" || partType === "text" || partType === "refusal") {
        message.parts.push({ type: "text", text: str(rawPart.text) ?? str(rawPart.refusal) ?? "" });
      } else if (partType === "input_image") message.parts.push(parseImageUrl(rawPart.image_url ?? rawPart.url));
      else unsupported(`Responses 内容类型 ${partType ?? "未知"} 不支持转换`);
    }
  }
}

function parseTools(tools: unknown, protocol: Protocol): CanonicalTool[] {
  if (tools === undefined) return [];
  if (!Array.isArray(tools)) unsupported(`${protocol} tools 必须是数组`);
  return tools.map((tool) => {
    if (!isObject(tool)) return unsupported(`${protocol} 工具定义必须是对象`);
    if (protocol === "responses") {
      if (tool.type !== "function" || typeof tool.name !== "string") unsupported("Responses 只支持函数工具转换");
      return { name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        parameters: isObject(tool.parameters) ? tool.parameters : {} };
    }
    if (protocol === "chat") {
      if (tool.type !== "function" || !isObject(tool.function) || typeof tool.function.name !== "string") unsupported("Chat 只支持函数工具转换");
      return { name: tool.function.name, ...(typeof tool.function.description === "string" ? { description: tool.function.description } : {}),
        parameters: isObject(tool.function.parameters) ? tool.function.parameters : {} };
    }
    if (typeof tool.name !== "string" || !isObject(tool.input_schema)) unsupported("Anthropic 只支持自定义函数工具转换");
    return { name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}), parameters: tool.input_schema };
  });
}

function parseToolChoice(value: unknown, protocol: Protocol): CanonicalToolChoice | undefined {
  if (value === undefined) return undefined;
  if (value === "auto" || value === "none" || value === "required" || value === "any") return value === "any" ? "required" : value;
  if (!isObject(value)) return unsupported(`${protocol} tool_choice 不支持转换`);
  if (protocol === "responses" && value.type === "function" && typeof value.name === "string") return { name: value.name };
  if (protocol === "chat" && value.type === "function" && isObject(value.function) && typeof value.function.name === "string") return { name: value.function.name };
  if (protocol === "anthropic" && value.type === "tool" && typeof value.name === "string") return { name: value.name };
  if (protocol === "anthropic" && value.type === "none") return "none";
  if (protocol === "anthropic" && (value.type === "auto" || value.type === "any")) return value.type === "any" ? "required" : "auto";
  return unsupported(`${protocol} tool_choice 不支持转换`);
}

function parseStop(value: unknown, protocol: Protocol): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) return value;
  return unsupported(`${protocol} 停止条件格式不支持转换`);
}

function parseResponsesRequest(body: JsonObject): CanonicalRequest {
  rejectUnknown(body, new Set(["model", "input", "instructions", "tools", "tool_choice", "max_output_tokens", "temperature", "top_p", "stream",
    "previous_response_id", "conversation", "store", "metadata", "prompt_cache_key", "include", "parallel_tool_calls", "user", "service_tier",
    "background", "truncation", "stream_options", "reasoning", "text", "safety_identifier", "prompt_cache_retention", "max_tool_calls", "top_logprobs"]), "responses");
  const messages: CanonicalMessage[] = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) messages.push({ role: "system", parts: [{ type: "text", text: body.instructions }] });
  parseResponsesInput(body.input, messages);
  const extras: JsonObject = {};
  for (const key of ["reasoning", "text", "include", "parallel_tool_calls"]) if (body[key] !== undefined) extras[key] = body[key];
  return {
    source: "responses", model: str(body.model) ?? unsupported("请求缺少 model"), messages,
    tools: parseTools(body.tools, "responses"), ...(parseToolChoice(body.tool_choice, "responses") ? { toolChoice: parseToolChoice(body.tool_choice, "responses") } : {}),
    ...(num(body.max_output_tokens) !== undefined ? { maxOutputTokens: num(body.max_output_tokens) } : {}),
    ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature) } : {}),
    ...(num(body.top_p) !== undefined ? { topP: num(body.top_p) } : {}), stream: body.stream === true, extras,
    ...(typeof body.previous_response_id === "string" ? { previousResponseId: body.previous_response_id } : {}),
    ...(typeof body.conversation === "string" ? { conversation: body.conversation } : {}),
  };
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
    else unsupported(`Chat 内容类型 ${str(part.type) ?? "未知"} 不支持转换`);
  }
}

function parseChatRequest(body: JsonObject): CanonicalRequest {
  rejectUnknown(body, new Set(["model", "messages", "tools", "tool_choice", "max_tokens", "max_completion_tokens", "temperature", "top_p", "stop",
    "stream", "stream_options", "response_format", "reasoning_effort", "metadata", "user", "n", "parallel_tool_calls", "logprobs", "top_logprobs",
    "presence_penalty", "frequency_penalty", "seed", "store", "logit_bias"]), "chat");
  if (!Array.isArray(body.messages)) unsupported("Chat messages 必须是数组");
  const messages: CanonicalMessage[] = [];
  for (const raw of body.messages) {
    if (!isObject(raw)) unsupported("Chat 消息必须是对象");
    const role = raw.role;
    if (role === "system" || role === "developer") {
      const message = lastMessage(messages, "system")!; parseChatContent(raw.content, message);
    } else if (role === "user") {
      const message = lastMessage(messages, "user")!; parseChatContent(raw.content, message);
    } else if (role === "assistant") {
      const message = lastMessage(messages, "assistant")!;
      parseChatContent(raw.content, message);
      if (raw.tool_calls !== undefined) {
        if (!Array.isArray(raw.tool_calls)) unsupported("Chat tool_calls 必须是数组");
        for (const call of raw.tool_calls) {
          if (!isObject(call) || !isObject(call.function) || call.type !== "function" || typeof call.function.name !== "string") unsupported("Chat 只支持函数工具调用");
          message.parts.push({ type: "tool_call", id: str(call.id) ?? unsupported("工具调用缺少 id"), name: call.function.name, arguments: str(call.function.arguments) ?? "{}" });
        }
      }
    } else if (role === "tool") {
      const message = lastMessage(messages, "user")!;
      message.parts.push({ type: "tool_result", callId: str(raw.tool_call_id) ?? unsupported("tool 消息缺少 tool_call_id"),
        content: typeof raw.content === "string" ? raw.content : Array.isArray(raw.content)
          ? raw.content.map((part) => isObject(part) && part.type === "text" ? str(part.text) ?? "" : unsupported("tool 消息只支持文本结果")).join("") : String(raw.content ?? "") });
    } else unsupported(`Chat 角色 ${String(role)} 不支持转换`);
  }
  const extras: JsonObject = {};
  for (const key of ["response_format", "reasoning_effort", "parallel_tool_calls", "logprobs", "top_logprobs", "presence_penalty", "frequency_penalty", "seed"]) {
    if (body[key] !== undefined) extras[key] = body[key];
  }
  if (body.n !== undefined && body.n !== 1) unsupported("接管路由只支持 n=1");
  const max = num(body.max_completion_tokens) ?? num(body.max_tokens);
  return {
    source: "chat", model: str(body.model) ?? unsupported("请求缺少 model"), messages,
    tools: parseTools(body.tools, "chat"), ...(parseToolChoice(body.tool_choice, "chat") ? { toolChoice: parseToolChoice(body.tool_choice, "chat") } : {}),
    ...(max !== undefined ? { maxOutputTokens: max } : {}), ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature) } : {}),
    ...(num(body.top_p) !== undefined ? { topP: num(body.top_p) } : {}), ...(parseStop(body.stop, "chat") ? { stop: parseStop(body.stop, "chat") } : {}),
    stream: body.stream === true, extras,
  };
}

function parseAnthropicContent(content: unknown, role: "user" | "assistant", messages: CanonicalMessage[]) {
  const message = lastMessage(messages, role)!;
  if (typeof content === "string") { message.parts.push({ type: "text", text: content }); return; }
  if (!Array.isArray(content)) unsupported("Anthropic 消息 content 必须是字符串或数组");
  for (const block of content) {
    if (typeof block === "string") { message.parts.push({ type: "text", text: block }); continue; }
    if (!isObject(block)) unsupported("Anthropic 内容块必须是对象");
    if (block.type === "text") message.parts.push({ type: "text", text: str(block.text) ?? "" });
    else if (block.type === "image") {
      const source = block.source;
      if (!isObject(source)) unsupported("Anthropic 图像缺少 source");
      if (source.type === "base64") message.parts.push({ type: "image", data: str(source.data) ?? "", mediaType: str(source.media_type) });
      else if (source.type === "url") message.parts.push({ type: "image", url: str(source.url) ?? "" });
      else unsupported("Anthropic 图像来源不支持转换");
    } else if (block.type === "tool_use") {
      message.parts.push({ type: "tool_call", id: str(block.id) ?? unsupported("tool_use 缺少 id"), name: str(block.name) ?? unsupported("tool_use 缺少 name"),
        arguments: JSON.stringify(isObject(block.input) ? block.input : {}) });
    } else if (block.type === "tool_result") {
      const raw = block.content;
      const text = typeof raw === "string" ? raw : Array.isArray(raw)
        ? raw.map((part) => isObject(part) && part.type === "text" ? str(part.text) ?? "" : unsupported("Anthropic 工具结果只支持文本")).join("") : "";
      message.parts.push({ type: "tool_result", callId: str(block.tool_use_id) ?? unsupported("tool_result 缺少 tool_use_id"), content: text, ...(block.is_error === true ? { isError: true } : {}) });
    } else if (block.type === "thinking" || block.type === "redacted_thinking") {
      message.parts.push({ type: "opaque", protocol: "anthropic", raw: block });
    } else unsupported(`Anthropic 内容块类型 ${str(block.type) ?? "未知"} 不支持转换`);
  }
}

function parseAnthropicRequest(body: JsonObject): CanonicalRequest {
  rejectUnknown(body, new Set(["model", "messages", "system", "tools", "tool_choice", "max_tokens", "temperature", "top_p", "stop_sequences",
    "stream", "thinking", "metadata", "service_tier", "top_k"]), "anthropic");
  const messages: CanonicalMessage[] = [];
  if (body.system !== undefined) {
    const system = lastMessage(messages, "system")!;
    if (typeof body.system === "string") system.parts.push({ type: "text", text: body.system });
    else if (Array.isArray(body.system)) for (const block of body.system) {
      if (!isObject(block) || block.type !== "text") unsupported("Anthropic system 只支持文本块");
      system.parts.push({ type: "text", text: str(block.text) ?? "" });
    } else unsupported("Anthropic system 必须是字符串或文本块数组");
  }
  if (!Array.isArray(body.messages)) unsupported("Anthropic messages 必须是数组");
  for (const item of body.messages) {
    if (!isObject(item) || (item.role !== "user" && item.role !== "assistant")) unsupported("Anthropic 消息角色必须是 user 或 assistant");
    parseAnthropicContent(item.content, item.role, messages);
  }
  const extras: JsonObject = {};
  for (const key of ["thinking", "top_k"]) if (body[key] !== undefined) extras[key] = body[key];
  return {
    source: "anthropic", model: str(body.model) ?? unsupported("请求缺少 model"), messages,
    tools: parseTools(body.tools, "anthropic"), ...(parseToolChoice(body.tool_choice, "anthropic") ? { toolChoice: parseToolChoice(body.tool_choice, "anthropic") } : {}),
    ...(num(body.max_tokens) !== undefined ? { maxOutputTokens: num(body.max_tokens) } : {}),
    ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature) } : {}),
    ...(num(body.top_p) !== undefined ? { topP: num(body.top_p) } : {}),
    ...(parseStop(body.stop_sequences, "anthropic") ? { stop: parseStop(body.stop_sequences, "anthropic") } : {}),
    stream: body.stream === true, extras,
  };
}

export function opaqueSource(providerId: string, targetId: string) { return `${providerId}\u0000${targetId}`; }

export function parseInferenceRequest(protocol: Protocol, body: JsonObject): CanonicalRequest {
  if (protocol === "responses") return parseResponsesRequest(body);
  if (protocol === "chat") return parseChatRequest(body);
  return parseAnthropicRequest(body);
}

function toolResultText(part: Extract<CanonicalPart, { type: "tool_result" }>) { return part.content; }

function encodeResponsesMessages(messages: CanonicalMessage[], extras: JsonObject, source?: string): JsonObject {
  const input: JsonObject[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = message.parts.filter((part): part is Extract<CanonicalPart, { type: "text" }> => part.type === "text").map((part) => part.text).join("");
      if (text) input.push({ role: "system", content: text });
      for (const part of message.parts) if (part.type !== "text") unsupported("system 消息只支持文本");
      continue;
    }
    if (message.role === "assistant") {
      const content: JsonObject[] = [];
      for (const part of message.parts) {
        if (part.type === "text") content.push({ type: "output_text", text: part.text });
        else if (part.type === "tool_call") input.push({ type: "function_call", call_id: part.id, name: part.name, arguments: part.arguments });
        else if (part.type === "opaque") { if (part.protocol !== "responses" || part.source !== source) unsupported("加密或不透明内容只能发送给产生它的上游"); input.push(part.raw); }
        else if (part.type === "reasoning") content.push({ type: "output_text", text: part.text });
        else unsupported("assistant 消息包含 Responses 不支持的内容");
      }
      if (content.length) input.push({ role: "assistant", content });
      continue;
    }
    const content: JsonObject[] = [];
    for (const part of message.parts) {
      if (part.type === "text") content.push({ type: "input_text", text: part.text });
      else if (part.type === "image") content.push({ type: "input_image", image_url: part.url ?? `data:${part.mediaType ?? "application/octet-stream"};base64,${part.data ?? ""}` });
      else if (part.type === "tool_result") { if (part.isError) unsupported("工具错误标记无法转换到 Responses"); input.push({ type: "function_call_output", call_id: part.callId, output: toolResultText(part) }); }
      else if (part.type === "opaque") { if (part.protocol !== "responses" || part.source !== source) unsupported("加密或不透明内容只能发送给产生它的上游"); input.push(part.raw); }
      else unsupported("user 消息包含 Responses 不支持的内容");
    }
    if (content.length) input.push({ role: "user", content });
  }
  return { input, extras };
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
      let text = "";
      const toolCalls: JsonObject[] = [];
      for (const part of message.parts) {
        if (part.type === "text" || part.type === "reasoning") text += part.text;
        else if (part.type === "tool_call") toolCalls.push({ id: part.id, type: "function", function: { name: part.name, arguments: part.arguments } });
        else unsupported("assistant 消息包含 Chat 不支持的内容");
      }
      const entry: JsonObject = { role: "assistant" };
      if (text || !toolCalls.length) entry.content = text;
      if (toolCalls.length) entry.tool_calls = toolCalls;
      result.push(entry);
      continue;
    }
    const content: JsonObject[] = [];
    let toolMessages = 0;
    for (const part of message.parts) {
      if (part.type === "text") content.push({ type: "text", text: part.text });
      else if (part.type === "image") content.push({ type: "image_url", image_url: { url: part.url ?? `data:${part.mediaType ?? "application/octet-stream"};base64,${part.data ?? ""}` } });
      else if (part.type === "tool_result") { if (part.isError) unsupported("工具错误标记无法转换到 Chat"); result.push({ role: "tool", tool_call_id: part.callId, content: toolResultText(part) }); toolMessages++; }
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

function encodeAnthropicMessages(messages: CanonicalMessage[], source?: string): { system: string; messages: JsonObject[] } {
  const system: string[] = [];
  const result: JsonObject[] = [];
  const add = (role: "user" | "assistant", blocks: JsonObject[]) => {
    if (!blocks.length) return;
    const last = result.at(-1);
    if (last?.role === role) (last.content as JsonObject[]).push(...blocks);
    else result.push({ role, content: blocks });
  };
  for (const message of messages) {
    if (message.role === "system") {
      for (const part of message.parts) if (part.type === "text") system.push(part.text); else unsupported("system 消息只支持文本");
      continue;
    }
    if (message.role === "assistant") {
      const blocks: JsonObject[] = [];
      for (const part of message.parts) {
        if (part.type === "text" || part.type === "reasoning") blocks.push({ type: "text", text: part.text });
        else if (part.type === "tool_call") {
          let input: unknown;
          try { input = JSON.parse(part.arguments || "{}"); } catch { input = unsupported("工具调用参数不是有效 JSON，不能转换为 Anthropic"); }
          blocks.push({ type: "tool_use", id: part.id, name: part.name, input: isObject(input) ? input : {} });
        } else if (part.type === "opaque") {
          if (part.protocol !== "anthropic" || part.source !== source) unsupported("加密或不透明内容只能发送给产生它的上游");
          blocks.push(part.raw);
        } else unsupported("assistant 消息包含 Anthropic 不支持的内容");
      }
      add("assistant", blocks);
      continue;
    }
    const blocks: JsonObject[] = [];
    for (const part of message.parts) {
      if (part.type === "text") blocks.push({ type: "text", text: part.text });
      else if (part.type === "image") blocks.push({ type: "image", source: part.url
        ? { type: "url", url: part.url } : { type: "base64", media_type: part.mediaType ?? "image/png", data: part.data ?? "" } });
      else if (part.type === "tool_result") blocks.push({ type: "tool_result", tool_use_id: part.callId, content: toolResultText(part), ...(part.isError ? { is_error: true } : {}) });
      else unsupported("user 消息包含 Anthropic 不支持的内容");
    }
    add("user", blocks);
  }
  return { system: system.join("\n\n"), messages: result };
}

export function encodeInferenceRequest(request: CanonicalRequest, target: Protocol, targetModel: string, options: { maxTokens?: number; source?: string } = {}): JsonObject {
  if (request.extras && Object.keys(request.extras).length && target !== request.source) {
    unsupported(`字段 ${Object.keys(request.extras).join("、")} 无法转换到 ${target} 协议`);
  }
  const extras = target === request.source ? request.extras : {};
  let body: JsonObject;
  if (target === "responses") {
    const encoded = encodeResponsesMessages(request.messages, extras, options.source);
    body = { model: targetModel, input: encoded.input, stream: request.stream, ...extras };
    if (request.tools.length) body.tools = request.tools.map((tool) => ({ type: "function", name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: tool.parameters }));
    if (request.toolChoice !== undefined) body.tool_choice = typeof request.toolChoice === "string" ? request.toolChoice : { type: "function", name: request.toolChoice.name };
    if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.stop !== undefined) unsupported("Responses 协议不支持停止序列转换");
  } else if (target === "chat") {
    body = { model: targetModel, messages: encodeChatMessages(request.messages), stream: request.stream, ...extras };
    if (request.tools.length) body.tools = request.tools.map((tool) => ({ type: "function", function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: tool.parameters } }));
    if (request.toolChoice !== undefined) body.tool_choice = typeof request.toolChoice === "string" ? request.toolChoice : { type: "function", function: { name: request.toolChoice.name } };
    if (request.maxOutputTokens !== undefined) body.max_completion_tokens = request.maxOutputTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.stop !== undefined) body.stop = request.stop;
  } else {
    const encoded = encodeAnthropicMessages(request.messages, options.source);
    body = { model: targetModel, ...(encoded.system ? { system: encoded.system } : {}), messages: encoded.messages, max_tokens: request.maxOutputTokens ?? options.maxTokens ?? 4096, stream: request.stream, ...extras };
    if (request.tools.length) body.tools = request.tools.map((tool) => ({ name: tool.name, ...(tool.description ? { description: tool.description } : {}), input_schema: tool.parameters }));
    if (request.toolChoice !== undefined) body.tool_choice = typeof request.toolChoice === "string"
      ? { type: request.toolChoice === "required" ? "any" : request.toolChoice === "none" ? "none" : "auto" }
      : { type: "tool", name: request.toolChoice.name };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.stop !== undefined) body.stop_sequences = request.stop;
  }
  return body;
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
        else if (content.type === "refusal") parts.push({ type: "text", text: str(content.refusal) ?? "" });
        else if (content.type === "reasoning_text") parts.push({ type: "reasoning", text: str(content.text) ?? "" });
        else unsupported(`Responses 输出内容 ${String(content.type)} 不支持转换`);
      }
    } else if (item.type === "function_call") {
      parts.push({ type: "tool_call", id: str(item.call_id) ?? str(item.id) ?? "call", name: str(item.name) ?? unsupported("function_call 缺少 name"), arguments: str(item.arguments) ?? "" });
    } else if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary) ? item.summary.flatMap((entry) => isObject(entry) && typeof entry.text === "string" ? [entry.text] : []).join("") : "";
      if (summary) parts.push({ type: "reasoning", text: summary });
      if (item.encrypted_content !== undefined) parts.push({ type: "opaque", protocol: "responses", raw: item, ...(source ? { source } : {}) });
    } else unsupported(`Responses 输出项 ${String(item.type)} 不支持转换`);
  }
  const usage = isObject(body.usage) ? body.usage : {};
  const hasTools = parts.some((part) => part.type === "tool_call");
  const finishReason = finishFromResponses(body);
  return { parts, finishReason: finishReason === "stop" && hasTools ? "tool_calls" : finishReason,
    usage: { inputTokens: num(usage.input_tokens) ?? 0, outputTokens: num(usage.output_tokens) ?? 0 } };
}

function parseChatResponse(body: JsonObject): CanonicalResponse {
  if (isObject(body.error)) unsupported("上游响应包含错误");
  if (!Array.isArray(body.choices) || !body.choices.length) unsupported("Chat 响应缺少 choices");
  const choice = body.choices[0];
  if (!isObject(choice)) unsupported("Chat 响应 choice 无效");
  const message = isObject(choice.message) ? choice.message : {};
  const parts: CanonicalPart[] = [];
  if (typeof message.content === "string" && message.content) parts.push({ type: "text", text: message.content });
  else if (Array.isArray(message.content)) for (const part of message.content) {
    if (isObject(part) && part.type === "text" && typeof part.text === "string") parts.push({ type: "text", text: part.text });
    else if (isObject(part) && part.type === "refusal" && typeof part.refusal === "string") parts.push({ type: "text", text: part.refusal });
    else unsupported("Chat 响应 content 类型不支持转换");
  }
  if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
    if (!isObject(call) || !isObject(call.function)) unsupported("Chat 工具调用格式不支持转换");
    parts.push({ type: "tool_call", id: str(call.id) ?? "call", name: str(call.function.name) ?? unsupported("Chat 工具调用缺少名称"), arguments: str(call.function.arguments) ?? "{}" });
  }
  if (typeof message.refusal === "string" && message.refusal) parts.push({ type: "text", text: message.refusal });
  if (message.reasoning_content !== undefined || message.reasoning !== undefined) {
    const text = str(message.reasoning_content) ?? str(message.reasoning);
    if (text) parts.push({ type: "reasoning", text });
  }
  const reason = choice.finish_reason;
  const finishReason: CanonicalResponse["finishReason"] = reason === "length" ? "length" : reason === "tool_calls" || reason === "function_call" ? "tool_calls"
    : reason === "content_filter" ? "content_filter" : "stop";
  const usage = isObject(body.usage) ? body.usage : {};
  return { parts, finishReason, usage: { inputTokens: num(usage.prompt_tokens) ?? 0, outputTokens: num(usage.completion_tokens) ?? 0 } };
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
    else unsupported(`Anthropic 响应块 ${String(block.type)} 不支持转换`);
  }
  const reason = body.stop_reason;
  const finishReason: CanonicalResponse["finishReason"] = reason === "max_tokens" ? "length" : reason === "tool_use" ? "tool_calls"
    : reason === "refusal" ? "content_filter" : "stop";
  const usage = isObject(body.usage) ? body.usage : {};
  return { parts, finishReason, usage: { inputTokens: num(usage.input_tokens) ?? 0, outputTokens: num(usage.output_tokens) ?? 0 } };
}

export function parseInferenceResponse(protocol: Protocol, body: JsonObject, source?: string): CanonicalResponse {
  if (protocol === "responses") return parseResponsesResponse(body, source);
  if (protocol === "chat") return parseChatResponse(body);
  return parseAnthropicResponse(body, source);
}

function publicParts(parts: CanonicalPart[], target: Protocol) {
  for (const part of parts) {
    if (part.type === "opaque" && part.protocol !== target) unsupported("上游返回的加密或不透明内容无法转换到公开协议");
    if (part.type === "image" || part.type === "tool_result") unsupported("上游返回了无法作为公开响应输出的内容");
  }
}

export function encodeInferenceResponse(protocol: Protocol, response: CanonicalResponse, publicModel: string, id: string, created: number): JsonObject {
  publicParts(response.parts, protocol);
  const text = response.parts.filter((part): part is Extract<CanonicalPart, { type: "text" }> => part.type === "text").map((part) => part.text).join("");
  const tools = response.parts.filter((part): part is Extract<CanonicalPart, { type: "tool_call" }> => part.type === "tool_call");
  const usage = response.usage;
  if (protocol === "responses") {
    const output: JsonObject[] = [];
    if (text) output.push({ id: `${id}_msg`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
    for (const part of response.parts) {
      if (part.type === "opaque" && part.protocol === "responses") output.push(part.raw);
      if (part.type === "reasoning") output.push({ id: `${id}_reason`, type: "reasoning", summary: [{ type: "summary_text", text: part.text }] });
    }
    for (const tool of tools) output.push({ id: tool.id, type: "function_call", status: "completed", call_id: tool.id, name: tool.name, arguments: tool.arguments });
    return { id, object: "response", created_at: created, status: response.finishReason === "length" ? "incomplete" : "completed",
      ...(response.finishReason === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
      model: publicModel, output, parallel_tool_calls: true, tool_choice: "auto", tools: [], usage: {
        input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.inputTokens + usage.outputTokens,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
      } };
  }
  if (protocol === "chat") {
    const message: JsonObject = { role: "assistant", content: text || (tools.length ? null : "") };
    if (tools.length) message.tool_calls = tools.map((tool, index) => ({ id: tool.id, index, type: "function", function: { name: tool.name, arguments: tool.arguments } }));
    const reason = response.finishReason === "length" ? "length" : response.finishReason === "tool_calls" ? "tool_calls"
      : response.finishReason === "content_filter" ? "content_filter" : "stop";
    return { id, object: "chat.completion", created, model: publicModel, choices: [{ index: 0, message, finish_reason: reason, logprobs: null }],
      usage: { prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, total_tokens: usage.inputTokens + usage.outputTokens } };
  }
  const content: JsonObject[] = [];
  if (text) content.push({ type: "text", text });
  for (const part of response.parts) if (part.type === "reasoning") content.push({ type: "thinking", thinking: part.text });
  for (const part of response.parts) if (part.type === "opaque" && part.protocol === "anthropic") content.push(part.raw);
  for (const tool of tools) {
    let input: unknown; try { input = JSON.parse(tool.arguments || "{}"); } catch { input = unsupported("上游工具参数不是有效 JSON"); }
    content.push({ type: "tool_use", id: tool.id, name: tool.name, input: isObject(input) ? input : {} });
  }
  const stopReason = response.finishReason === "length" ? "max_tokens" : response.finishReason === "tool_calls" ? "tool_use"
    : response.finishReason === "content_filter" ? "refusal" : "end_turn";
  return { id, type: "message", role: "assistant", model: publicModel, content, stop_reason: stopReason, stop_sequence: null,
    usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } };
}

// ---------- Streaming ----------

interface SseEvent { event?: string; data: string }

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

async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const parser = createSseParser();
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { completed = true; break; }
      for (const frame of parser.push(value)) {
        const event = parseSseFrame(frame);
        if (event) yield event;
      }
    }
    for (const frame of parser.flush()) {
      const event = parseSseFrame(frame);
      if (event) yield event;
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

async function* chatStream(body: ReadableStream<Uint8Array>): AsyncGenerator<CanonicalStreamEvent> {
  let finished = false;
  for await (const event of readSse(body)) {
    if (event.data === "[DONE]") { if (!finished) yield { type: "finish", reason: "stop" }; return; }
    let chunk: JsonObject;
    try { chunk = JSON.parse(event.data); } catch { throw new TranslationError("Chat 流返回了无效 JSON"); }
    if (isObject(chunk.error)) { yield { type: "error", message: str(chunk.error.message) ?? "上游错误" }; return; }
    const usage = isObject(chunk.usage) ? chunk.usage : undefined;
    if (usage) yield { type: "usage", ...(num(usage.prompt_tokens) !== undefined ? { inputTokens: num(usage.prompt_tokens) } : {}), ...(num(usage.completion_tokens) !== undefined ? { outputTokens: num(usage.completion_tokens) } : {}) };
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    if (!isObject(choice)) continue;
    const delta = isObject(choice.delta) ? choice.delta : {};
    if (typeof delta.content === "string" && delta.content) yield { type: "text", text: delta.content };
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
    if (typeof choice.finish_reason === "string") { finished = true; yield { type: "finish", reason: mapChatFinish(choice.finish_reason) }; }
  }
  if (!finished) unsupported("Chat 流在结束原因之前中断");
}

async function* responsesStream(body: ReadableStream<Uint8Array>): AsyncGenerator<CanonicalStreamEvent> {
  const tools = new Map<number, number>();
  let nextTool = 0, finished = false;
  for await (const event of readSse(body)) {
    let data: JsonObject;
    try { data = JSON.parse(event.data); } catch { continue; }
    const type = str(data.type) ?? event.event;
    if (type === "response.output_text.delta") { if (typeof data.delta === "string") yield { type: "text", text: data.delta }; continue; }
    if (type === "response.refusal.delta") { if (typeof data.delta === "string") yield { type: "text", text: data.delta }; continue; }
    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
      if (typeof data.delta === "string") yield { type: "reasoning", text: data.delta }; continue;
    }
    if (type === "response.output_item.added") {
      const item = isObject(data.item) ? data.item : {};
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
      const responseObj = parseResponsesResponse({ ...response, status: type === "response.incomplete" ? "incomplete" : response.status ?? "completed" });
      yield { type: "usage", inputTokens: responseObj.usage.inputTokens, outputTokens: responseObj.usage.outputTokens };
      if (!finished) { finished = true; yield { type: "finish", reason: responseObj.finishReason }; }
      return;
    }
    if (type === "response.failed" || type === "error") {
      const response = isObject(data.response) ? data.response : {};
      const error = isObject(data.error) ? data.error : isObject(response.error) ? response.error : isObject(response) ? data : {};
      yield { type: "error", message: str(error.message) ?? str(data.message) ?? "上游响应失败" }; return;
    }
  }
  if (!finished) unsupported("Responses 流在完成事件之前中断");
}

async function* anthropicStream(body: ReadableStream<Uint8Array>): AsyncGenerator<CanonicalStreamEvent> {
  const tools = new Map<number, number>();
  let nextTool = 0, finished = false;
  for await (const event of readSse(body)) {
    let data: JsonObject;
    try { data = JSON.parse(event.data); } catch { continue; }
    const type = str(data.type) ?? event.event;
    if (type === "message_start") {
      const message = isObject(data.message) ? data.message : {};
      const usage = isObject(message.usage) ? message.usage : {};
      if (num(usage.input_tokens) !== undefined) yield { type: "usage", inputTokens: num(usage.input_tokens) };
      continue;
    }
    if (type === "content_block_start") {
      const block = isObject(data.content_block) ? data.content_block : {};
      if (block.type === "tool_use") {
        const index = nextTool++;
        tools.set(num(data.index) ?? 0, index);
        yield { type: "tool_start", index, id: str(block.id) ?? `call_${index}`, name: str(block.name) ?? "" };
      } else if (block.type === "thinking") {
        if (typeof block.thinking === "string" && block.thinking) yield { type: "reasoning", text: block.thinking };
      } else if (block.type !== "text") yield { type: "error", message: `Anthropic 流内容块 ${String(block.type)} 不支持跨协议输出` };
      continue;
    }
    if (type === "content_block_delta") {
      const delta = isObject(data.delta) ? data.delta : {};
      if (delta.type === "text_delta" && typeof delta.text === "string") yield { type: "text", text: delta.text };
      else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") yield { type: "tool_args", index: tools.get(num(data.index) ?? 0) ?? 0, delta: delta.partial_json };
      else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") yield { type: "reasoning", text: delta.thinking };
      else if (delta.type === "signature_delta") { /* 只属于 Anthropic 的加密签名；公开到其他协议时不能携带 */ }
      continue;
    }
    if (type === "message_delta") {
      const delta = isObject(data.delta) ? data.delta : {};
      const usage = isObject(data.usage) ? data.usage : {};
      if (num(usage.output_tokens) !== undefined) yield { type: "usage", outputTokens: num(usage.output_tokens) };
      if (num(usage.input_tokens) !== undefined) yield { type: "usage", inputTokens: num(usage.input_tokens) };
      if (!finished && typeof delta.stop_reason === "string") { finished = true; yield { type: "finish", reason: delta.stop_reason === "max_tokens" ? "length" : delta.stop_reason === "tool_use" ? "tool_calls" : delta.stop_reason === "refusal" ? "content_filter" : "stop" }; }
      continue;
    }
    if (type === "message_stop") {
      if (!finished) { finished = true; yield { type: "finish", reason: "stop" }; }
      return;
    }
    if (type === "error") {
      const error = isObject(data.error) ? data.error : {};
      yield { type: "error", message: str(error.message) ?? "上游错误" }; return;
    }
  }
  if (!finished) unsupported("Anthropic 流在结束原因之前中断");
}

export function streamEvents(protocol: Protocol, body: ReadableStream<Uint8Array>): AsyncGenerator<CanonicalStreamEvent> {
  if (protocol === "responses") return responsesStream(body);
  if (protocol === "chat") return chatStream(body);
  return anthropicStream(body);
}

const encoder = new TextEncoder();
function sse(event: string | undefined, data: JsonObject | string) {
  return encoder.encode(`${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
}

function mapReasonForChat(reason: CanonicalResponse["finishReason"]) {
  return reason === "length" ? "length" : reason === "tool_calls" ? "tool_calls" : reason === "content_filter" ? "content_filter" : "stop";
}

function encodeResponsesStream(events: AsyncGenerator<CanonicalStreamEvent>, publicModel: string, id: string, created: number): ReadableStream<Uint8Array> {
  let text = "", toolCounter = 0, nextOutput = 0, messageIndex: number | undefined, finished = false;
  let outputChars = 0;
  const toolEntries: { index: number; outputIndex: number; item: JsonObject; args: string }[] = [];
  let usage = { inputTokens: 0, outputTokens: 0 };
  let finish: CanonicalResponse["finishReason"] = "stop";
  const tooLarge = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    finished = true;
    controller.enqueue(sse("error", { type: "error", code: "output_too_large", message: "Translated response exceeds the size limit", param: null }));
    controller.close();
    void events.return(undefined).catch(() => {});
  };
  const fullResponse = (status: string) => ({
    id, object: "response", created_at: created, status, model: publicModel,
    output: [
      ...(text || messageIndex !== undefined ? [{ id: `${id}_msg`, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] }] : []),
      ...toolEntries.map((entry) => entry.item),
    ],
    usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.inputTokens + usage.outputTokens },
    ...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
  });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const next = await events.next();
        if (next.done) {
          if (!finished) controller.close();
          return;
        }
        const event = next.value;
        if (event.type === "text") {
          if (messageIndex === undefined) {
            messageIndex = nextOutput++;
            controller.enqueue(sse("response.output_item.added", { type: "response.output_item.added", output_index: messageIndex, item: { id: `${id}_msg`, type: "message", status: "in_progress", role: "assistant", content: [] } }));
            controller.enqueue(sse("response.content_part.added", { type: "response.content_part.added", item_id: `${id}_msg`, output_index: messageIndex, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }));
          }
          outputChars += event.text.length;
          if (outputChars > SSE_EVENT_LIMIT) { tooLarge(controller); return; }
          text += event.text;
          controller.enqueue(sse("response.output_text.delta", { type: "response.output_text.delta", item_id: `${id}_msg`, output_index: messageIndex, content_index: 0, delta: event.text }));
          return;
        }
        if (event.type === "reasoning") {
          controller.enqueue(sse("response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta", delta: event.text }));
          return;
        }
        if (event.type === "tool_start") {
          const outputIndex = nextOutput++;
          const entry = { index: event.index, outputIndex, item: { id: event.id, type: "function_call", status: "in_progress", call_id: event.id, name: event.name, arguments: "" }, args: "" };
          toolEntries.push(entry);
          controller.enqueue(sse("response.output_item.added", { type: "response.output_item.added", output_index: outputIndex, item: entry.item }));
          return;
        }
        if (event.type === "tool_args") {
          const entry = toolEntries.find((item) => item.index === event.index);
          if (!entry) continue;
          outputChars += event.delta.length;
          if (outputChars > SSE_EVENT_LIMIT) { tooLarge(controller); return; }
          entry.args += event.delta;
          controller.enqueue(sse("response.function_call_arguments.delta", { type: "response.function_call_arguments.delta", item_id: entry.item.id as string, output_index: entry.outputIndex, delta: event.delta }));
          return;
        }
        if (event.type === "usage") {
          if (event.inputTokens !== undefined) usage.inputTokens = event.inputTokens;
          if (event.outputTokens !== undefined) usage.outputTokens = event.outputTokens;
          continue;
        }
        if (event.type === "error") {
          controller.enqueue(sse("error", { type: "error", code: "translation_error", message: event.message, param: null }));
          controller.close();
          return;
        }
        if (event.type === "finish") {
          finish = event.reason;
          finished = true;
          for (const entry of toolEntries) {
            entry.item.status = "completed";
            entry.item.arguments = entry.args;
            controller.enqueue(sse("response.output_item.done", { type: "response.output_item.done", output_index: entry.outputIndex, item: entry.item }));
          }
          const completed = fullResponse(finish === "length" ? "incomplete" : "completed");
          controller.enqueue(sse(finish === "length" ? "response.incomplete" : "response.completed", { type: finish === "length" ? "response.incomplete" : "response.completed", response: completed }));
          controller.close();
          return;
        }
      }
    },
    async cancel(reason) { await events.return(undefined); },
  });
}

function encodeChatStream(events: AsyncGenerator<CanonicalStreamEvent>, publicModel: string, id: string, created: number): ReadableStream<Uint8Array> {
  const chunk = (delta: JsonObject, finishReason: string | null = null) => sse(undefined, { id, object: "chat.completion.chunk", created, model: publicModel,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }] });
  const toolIndexes = new Map<number, number>();
  let nextTool = 0, started = false, closed = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await events.next();
      if (next.done) { if (!closed) { controller.enqueue(sse(undefined, "[DONE]")); closed = true; controller.close(); } return; }
      const event = next.value;
      if (!started) { started = true; controller.enqueue(chunk({ role: "assistant", content: "" })); }
      if (event.type === "text") controller.enqueue(chunk({ content: event.text }));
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
          usage: { prompt_tokens: event.inputTokens ?? 0, completion_tokens: event.outputTokens ?? 0, total_tokens: (event.inputTokens ?? 0) + (event.outputTokens ?? 0) } }));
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
  let initialized = false, blockIndex = -1, current: { kind: "text" | "tool"; index?: number } | undefined;
  let inputTokens = 0, outputTokens = 0, closed = false;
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
        if (event.type === "text") {
          if (current?.kind !== "text") { closeBlock(controller); blockIndex++; current = { kind: "text" }; controller.enqueue(sse("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } })); }
          controller.enqueue(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: event.text } }));
          return;
        }
        if (event.type === "reasoning") {
          if (current?.kind !== "text") { closeBlock(controller); blockIndex++; current = { kind: "text" }; controller.enqueue(sse("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } })); }
          controller.enqueue(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: event.text } }));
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
          if (event.inputTokens !== undefined) inputTokens = event.inputTokens;
          if (event.outputTokens !== undefined) outputTokens = event.outputTokens;
          continue;
        }
        if (event.type === "finish") {
          closeBlock(controller);
          const stop = event.reason === "length" ? "max_tokens" : event.reason === "tool_calls" ? "tool_use" : event.reason === "content_filter" ? "refusal" : "end_turn";
          controller.enqueue(sse("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: outputTokens } }));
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

export async function collectStreamResponse(events: AsyncGenerator<CanonicalStreamEvent>): Promise<{ response?: CanonicalResponse; error?: string }> {
  const parts: CanonicalPart[] = [];
  let finish: CanonicalResponse["finishReason"] | undefined;
  let error: string | undefined;
  let chars = 0;
  const usage = { inputTokens: 0, outputTokens: 0 };
  const toolByIndex = new Map<number, Extract<CanonicalPart, { type: "tool_call" }>>();
  for await (const event of events) {
    if (event.type === "text") {
      chars += event.text.length;
      if (chars > SSE_EVENT_LIMIT) return { error: "上游流输出超过大小限制" };
      const last = parts.at(-1);
      if (last?.type === "text") last.text += event.text;
      else if (event.text) parts.push({ type: "text", text: event.text });
    } else if (event.type === "reasoning") {
      chars += event.text.length;
      if (chars > SSE_EVENT_LIMIT) return { error: "上游流输出超过大小限制" };
      const last = parts.at(-1);
      if (last?.type === "reasoning") last.text += event.text;
      else if (event.text) parts.push({ type: "reasoning", text: event.text });
    } else if (event.type === "tool_start") {
      const tool: Extract<CanonicalPart, { type: "tool_call" }> = { type: "tool_call", id: event.id, name: event.name, arguments: "" };
      parts.push(tool); toolByIndex.set(event.index, tool);
    } else if (event.type === "tool_args") {
      const tool = toolByIndex.get(event.index);
      if (tool) {
        chars += event.delta.length;
        if (chars > SSE_EVENT_LIMIT) return { error: "上游流输出超过大小限制" };
        tool.arguments += event.delta;
      }
    } else if (event.type === "usage") {
      if (event.inputTokens !== undefined) usage.inputTokens = event.inputTokens;
      if (event.outputTokens !== undefined) usage.outputTokens = event.outputTokens;
    } else if (event.type === "finish") finish = event.reason;
    else if (event.type === "error") error = event.message;
  }
  if (error) return { error };
  if (!finish) return { error: "上游流在结束前中断" };
  return { response: { parts, finishReason: finish, usage } };
}

export function modelSupportsTools(protocol: Protocol) { return protocol === "responses" || protocol === "chat" || protocol === "anthropic"; }
