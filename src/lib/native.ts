import { HTTPError } from "./session-request.ts";
import { BODY_LIMIT } from "./session-http.ts";
import type { JsonObject } from "./types.ts";

export function isToolCall(item: JsonObject | undefined) {
  return typeof item?.type === "string" && item.type.endsWith("_call");
}

export const HANDOFF_INSTRUCTIONS = "正常完成当前任务。在本轮助手文本末尾附上一份简短的 HANDOFF.md 交接记录，"
  + "用 <HANDOFF.md> 和 </HANDOFF.md> 包围。记录用户目标、约束、已确认的决策、工具结果、已验证进度和待办。"
  + "省略凭据与私密信息。交接记录由插件保存，无需写文件或调用额外工具。";

export function collectResponseOutput() {
  const messages: JsonObject[] = [];
  const textParts = new Map<number, Map<number, string>>();
  const toolCalls = new Map<number, JsonObject>();
  function observe(event: JsonObject) {
    if (event.type === "response.output_text.delta" || event.type === "response.output_text.done" || event.type === "response.content_part.done") {
      const index = event.output_index ?? 0, part = event.content_index ?? 0;
      const parts = textParts.get(index) ?? new Map<number, string>();
      const value = event.type === "response.content_part.done" ? (event.part?.type === "output_text" ? event.part.text : undefined)
        : event.type === "response.output_text.done" ? event.text : event.delta;
      if (typeof value === "string") {
        parts.set(part, event.type === "response.output_text.delta" ? (parts.get(part) ?? "") + value : value);
        textParts.set(index, parts);
      }
    }
    if (event.type === "response.output_item.done") {
      if (isToolCall(event.item)) toolCalls.set(event.output_index ?? 0, event.item);
      if (event.item?.type === "message" && (event.item.status ?? "completed") === "completed") messages.push(event.item);
    }
  }
  function complete(output: JsonObject[]) {
    // Some upstreams publish the item only in output_item.done.
    const hasText = (item: JsonObject) => item?.type === "message" && Array.isArray(item.content) && item.content.some((part: JsonObject) =>
      part.type === "output_text" && typeof part.text === "string" && part.text.trim());
    if (!output.some(hasText)) {
      if (messages.some(hasText)) output.push(...messages);
      else if (textParts.size) {
        const ordered = [...textParts].sort(([a], [b]) => a - b);
        const content = ordered.flatMap(([, parts]) => [...parts].sort(([a], [b]) => a - b).map(([, text]) => ({ type: "output_text", text })));
        output.push({ type: "message", role: "assistant", status: "completed", content });
      }
    }
    if (!output.some(isToolCall)) output.push(...toolCalls.values());
  }
  return { observe, complete };
}

// Native compression may return JSON or SSE, independently of Content-Type.
function nativeParser() {
  const compactions: JsonObject[] = [];
  const output = collectResponseOutput();
  let buffer = "", json: boolean | undefined;
  return (text: string, end: boolean): JsonObject | undefined => {
    buffer += text;
    if (json === undefined && buffer.trimStart()) json = buffer.trimStart().startsWith("{");
    if (json) return end ? JSON.parse(buffer) : undefined;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer)) || (end && buffer)) {
      const frame = boundary ? buffer.slice(0, boundary.index) : buffer;
      buffer = boundary ? buffer.slice(boundary.index + boundary[0].length) : "";
      const terminal = parseFrame(frame);
      if (terminal) return terminal;
    }
    if (end) throw new Error("Native compaction stream ended without a completed response");
  };
  function parseFrame(frame: string): JsonObject | undefined {
    const raw = frame.split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart()).join("\n");
    if (!raw) return;
    if (raw === "[DONE]") throw new Error("Native compaction stream ended without a completed response");
    const event: JsonObject = JSON.parse(raw);
    if (event.error || ["error", "response.failed", "response.incomplete", "response.cancelled"].includes(event.type)) {
      const detail = event.error ?? event.response?.error ?? event;
      throw Object.assign(new Error(typeof detail.message === "string" ? detail.message : `Native compaction ended with ${event.type}`), {
        code: detail.code ?? detail.type ?? "native_stream_error",
      });
    }
    output.observe(event);
    if (event.type === "response.output_item.done" && event.item?.type === "compaction") compactions.push(event.item);
    if (event.type !== "response.completed") return;
    const terminal = event.response;
    if (terminal?.status !== "completed" || !Array.isArray(terminal.output)) throw new Error("Invalid native compaction terminal response");
    output.complete(terminal.output);
    for (const item of compactions) {
      if (!terminal.output.some((other: JsonObject) => other.type === "compaction" && other.encrypted_content === item.encrypted_content)) terminal.output.push(item);
    }
    return terminal;
  }
}

export function parseNativeResponse(text: string) {
  return nativeParser()(text, true)!;
}

export async function readNativeResponse(body: Response["body"]) {
  const reader = body!.getReader(), decoder = new TextDecoder(), parse = nativeParser();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return parse(decoder.decode(), true)!;
      size += value.byteLength;
      if (size > BODY_LIMIT) throw new HTTPError(413, "body_too_large", "Response body exceeds the configured limit");
      const terminal = parse(decoder.decode(value, { stream: true }), false);
      if (terminal) return terminal;
    }
  } finally {
    // A complete terminal frame ends internal SSE even if the peer holds HTTP open.
    void reader.cancel().catch(() => {});
  }
}

export function restorations(prefix: JsonObject[]) {
  const tools = prefix.filter((x) => x.type === "additional_tools"
    || (["system", "developer"].includes(x.role) && [undefined, "message"].includes(x.type)));
  const update: JsonObject = { type: "configuration_update" };
  for (const item of prefix) {
    if (item.type !== "configuration_update") continue;
    if (item.reasoning?.effort !== undefined) update.reasoning = { effort: item.reasoning.effort };
    if (item.text?.format !== undefined) update.text = { format: item.text.format };
  }
  return [...tools, ...(Object.keys(update).length > 1 ? [update] : [])];
}
