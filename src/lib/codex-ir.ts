import { identityIR, type IdentityPolicy, type HeaderOverrides } from "./session-identity.ts";
import { parseInferenceRequest, type CanonicalMessage, type CanonicalRequest } from "./protocol-translate.ts";
import type { RequestIR } from "./gateway-ir.ts";
import type { JsonObject } from "./types.ts";

// Keep forced header changes out of the wire until model and provider headers have been merged.
export class ProjectedRequest extends Request {
  overrides?: HeaderOverrides;
  constructor(url: string, init: RequestInit, overrides?: HeaderOverrides) {
    super(url, init);
    this.overrides = overrides;
  }
}

function cleanText(text: string) {
  return text.replace(/<subagent_notification>([\s\S]*?)<\/subagent_notification>/g, (_, value: string) => {
    try {
      const data = JSON.parse(value);
      if (typeof data === "string") return data;
      const content = data.status ?? data.message ?? data.result;
      if (content != null) return typeof content === "string" ? content : JSON.stringify(content);
      const { agent_id, agent_name, agent_path, agent_nickname, ...rest } = data;
      return JSON.stringify(rest);
    } catch { return value; }
  }).replace(/<subagents>[\s\S]*?<\/subagents>/g, "");
}

function cleanItem(item: JsonObject): JsonObject {
  if (!item || typeof item !== "object") return item;
  const agent = item.type === "agent_message";
  if (!agent && !["user", "developer", "system"].includes(item.role)) return item;
  const next = { ...item };
  if (agent) {
    next.type = "message";
    next.role = "user";
    for (const key of ["author", "recipient", "id"]) delete next[key];
  }
  const kinds = item.internal_chat_message_metadata_passthrough?.content_item_kinds;
  const hint = (index: number) => {
    const kind = kinds?.[index];
    return typeof kind === "string" && kind.startsWith("multi_agent.") && kind !== "multi_agent.subagent_notification";
  };
  if (Array.isArray(kinds) && kinds.some(key => typeof key === "string" && key.startsWith("multi_agent.")))
    delete next.internal_chat_message_metadata_passthrough;
  if (typeof item.content === "string") next.content = hint(0) ? "" : cleanText(item.content);
  if (Array.isArray(item.content)) next.content = item.content.flatMap((part: JsonObject, index: number) => {
    if (typeof part?.text !== "string" || !["text", "input_text"].includes(part.type)) return [part];
    return hint(index) ? [] : [{ ...part, text: cleanText(part.text) }];
  });
  return next;
}

function cleanHistory(messages: CanonicalMessage[]): CanonicalMessage[] {
  return messages.map(message => ({ ...message, parts: message.parts.map(part => {
    if (part.type === "text" && message.role !== "assistant") return { ...part, text: cleanText(part.text) };
    if (part.type === "native" || part.type === "opaque") return { ...part, raw: cleanItem(part.raw) };
    return part;
  }) }));
}

export function transformIR(source: RequestIR, policy: IdentityPolicy, scope: string, kind: "turn" | "compaction" = "turn") {
  const result = identityIR(source, policy, scope, kind);
  const { body } = result;
  if (policy.stripSubagent) {
    const key = source.source === "responses" ? "input" : "messages";
    if (Array.isArray(body[key])) body[key] = body[key].map(cleanItem).filter((item: JsonObject) =>
      item.role !== "developer" || item.content?.length !== 0);
    else if (typeof body[key] === "string") body[key] = cleanText(body[key]);
    if (Array.isArray(body.instructions)) body.instructions = body.instructions.map(cleanItem);
  }
  if (policy.useCodexHeaders && source.source === "responses" && body.instructions) {
    const prefix = typeof body.instructions === "string" ? [{ role: "developer", content: body.instructions }] : body.instructions;
    if (Array.isArray(prefix)) {
      const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input ?? [];
      body.input = [...prefix, ...input];
      delete body.instructions;
    }
  }
  return result;
}

// Never mutate the public history or a subsequent fallback candidate's IR.
export function providerIR(source: CanonicalRequest, policy: IdentityPolicy, scope: string,
  history: CanonicalMessage[] = [], continuation: CanonicalMessage[] = []) {
  if (!policy.stripSubagent && !policy.useCodexHeaders) return {
    request: { ...source, messages: [...history, ...source.messages, ...continuation] }, history, continuation,
    overrides: undefined,
  };
  const { body, headers, overrides, responseFields } = transformIR(source, policy, scope);
  if (policy.stripSubagent) {
    history = cleanHistory(history);
    continuation = cleanHistory(continuation);
  }
  const request = parseInferenceRequest(source.source, body, headers);
  request.responseFields = responseFields;
  request.messages = [...history, ...request.messages, ...continuation];
  if (policy.useCodexHeaders) {
    if (source.toolChoice !== undefined) delete responseFields.tool_choice;
    request.developerInstructions = true;
  }
  return { request, history, continuation, overrides };
}
