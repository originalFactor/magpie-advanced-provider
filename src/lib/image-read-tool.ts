import { randomUUID } from "node:crypto";
import { emptyMessage } from "./session-http.ts";
import type { JsonObject, Protocol } from "./types.ts";

const IMAGE_TYPE = { responses: "input_image", chat: "image_url", anthropic: "image" };
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodePath(path: string) {
  return path.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    if (!entity.startsWith("#")) return ENTITIES[entity.toLowerCase()];
    const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

// The host can supply the attachment path in a separate <image ...> text block.
function collectImagePaths(text: string, paths: (string | undefined)[]) {
  for (const tag of text.matchAll(/<image(?=[\s>])(?:[^<>"']|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*>/gi)) {
    let path: string | undefined;
    for (const attr of tag[0].matchAll(/\s([^\s=>]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s>]+))/g)) {
      if (attr[1].toLowerCase() !== "path") continue;
      const raw = attr[2]?.replaceAll('\\"', '"') ?? attr[3]?.replaceAll("\\'", "'") ?? attr[4];
      if (raw.trim()) path = decodePath(raw);
      break;
    }
    paths.push(path);
  }
}

function collectIds(value: unknown, ids: Set<string>) {
  if (typeof value === "string") {
    if (value.includes("_image_read_")) {
      for (const id of value.match(/(?:call|fc|fco)_image_read_\d+/g) ?? []) ids.add(id);
    }
  } else if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectIds(entry, ids);
  }
}

function imageIds(body: JsonObject) {
  // Incremental requests omit the earlier calls, so their IDs cannot be enumerated locally.
  if (body.previous_response_id || body.conversation) return (prefix: string) => prefix + "_image_read_" + randomUUID();
  const ids = new Set<string>();
  collectIds(body, ids);
  const counters = new Map<string, number>();
  return (prefix: string) => {
    let index = counters.get(prefix) ?? 1;
    const stem = prefix + "_image_read_";
    while (ids.has(stem + index)) index++;
    counters.set(prefix, index + 1);
    return stem + index;
  };
}

function imageBlock(block: JsonObject, protocol: Protocol) {
  if (protocol === "anthropic") return block;
  const raw = block.image_url;
  const url = typeof raw === "string" ? raw : raw?.url ?? block.url;
  if (typeof url !== "string") return block;
  const detail = block.detail ?? raw?.detail;
  const options = detail === undefined ? {} : { detail };
  if (protocol === "responses") return { ...block, image_url: url, ...options };
  const { detail: _detail, ...image } = block;
  return { ...image, image_url: { ...(typeof raw === "object" ? raw : {}), url, ...options } };
}

export function rewriteImageReadTool(body: JsonObject, protocol: Protocol): JsonObject {
  const field = protocol === "responses" ? "input" : "messages";
  const items: JsonObject[] = body[field];
  if (!Array.isArray(items)) return body;
  const imageType = IMAGE_TYPE[protocol];
  const messages: JsonObject[] = [];
  let imageIndex = 0;
  let nextId: ReturnType<typeof imageIds> | undefined;
  let anthropicResults: JsonObject[] | undefined;
  function append(message: JsonObject) {
    if (anthropicResults && message?.role === "user" && (typeof message.content === "string" || Array.isArray(message.content))) {
      const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
      messages[messages.length - 1] = { ...message, content: [...anthropicResults, ...content] };
    } else messages.push(message);
    anthropicResults = undefined;
  }

  for (const item of items) {
    const content = item?.content;
    if (item?.role !== "user" || (item.type !== undefined && item.type !== "message") || !Array.isArray(content)
      || !content.some((block) => block?.type === imageType)) {
      append(item);
      continue;
    }
    nextId ??= imageIds(body);
    const paths: (string | undefined)[] = [];
    const remaining = [], calls: JsonObject[] = [], results: JsonObject[] = [];
    for (const block of content) {
      if (block?.type !== imageType) {
        remaining.push(block);
        const text = typeof block === "string" ? block : block?.text;
        if (typeof text === "string") collectImagePaths(text, paths);
        continue;
      }
      imageIndex++;
      const path = paths.shift() ?? "image-" + imageIndex;
      const id = nextId("call"), name = "view_image";
      const image = imageBlock(block, protocol);
      if (protocol === "responses") {
        calls.push({ type: "function_call", status: "completed", id: nextId("fc"), call_id: id, name, arguments: JSON.stringify({ path }) });
        results.push({ type: "function_call_output", id: nextId("fco"), call_id: id, output: [image] });
      } else if (protocol === "chat") {
        calls.push({ type: "function", id, function: { name, arguments: JSON.stringify({ path }) } });
        results.push({ role: "tool", tool_call_id: id, content: [image] });
      } else {
        calls.push({ type: "tool_use", id, name, input: { path } });
        results.push({ type: "tool_result", tool_use_id: id, content: [image] });
      }
    }
    const user = { ...item, content: remaining };
    if (!emptyMessage(user)) append(user);
    if (protocol === "responses") {
      for (const [index, call] of calls.entries()) messages.push(call, results[index]);
      continue;
    }
    const previous = messages.findLast((message) => message.role !== "system" && message.role !== "developer");
    if (!previous || previous.role === "assistant") {
      // These protocols need a user turn before the assistant can request an image.
      messages.push({ role: "user", content: protocol === "chat" ? "\u200b" : [{ type: "text", text: "\u200b" }] });
    }
    if (protocol === "chat") messages.push({ role: "assistant", content: null, tool_calls: calls }, ...results);
    else {
      messages.push({ role: "assistant", content: calls }, { role: "user", content: results });
      anthropicResults = results;
    }
  }
  return imageIndex ? { ...body, [field]: messages } : body;
}
