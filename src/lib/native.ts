import { HTTPError } from "./session-request.ts";
import { BODY_LIMIT } from "./session-http.ts";
import type { JsonObject } from "./types.ts";

// Native compression may return JSON or SSE, independently of Content-Type.
function nativeParser() {
  const compactions: JsonObject[] = [];
  const messages: JsonObject[] = [];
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
    if (event.type === "response.output_item.done") {
      if (event.item?.type === "compaction") compactions.push(event.item);
      if (event.item?.type === "message" && (event.item.status ?? "completed") === "completed") messages.push(event.item);
    }
    if (event.type !== "response.completed") return;
    const terminal = event.response;
    if (terminal?.status !== "completed" || !Array.isArray(terminal.output)) throw new Error("Invalid native compaction terminal response");
    // Some upstreams publish the item only in output_item.done.
    if (messages.length && !terminal.output.some((item: JsonObject) => item.type === "message")) terminal.output.push(...messages);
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
