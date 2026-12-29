import { hash } from "./session-store.ts";
import type { JsonObject } from "./types.ts";

const SESSION_HEADERS = ["session-id", "session_id", "x-session-id"];
const THREAD_HEADERS = ["thread-id", "thread_id", "conversation-id", "conversation_id", "x-conversation-id"];
export const sessionHeaderNames = new Set([...SESSION_HEADERS, ...THREAD_HEADERS]);
const CODEX_DEFAULTS: Record<string, string> = {
  "x-codex-beta-features": "remote_compaction_v2",
  "x-codex-exclude": "tools,usage.attribution",
  "x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
};
const string = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
const object = (value: unknown): JsonObject | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;

function parsedObject(value: unknown) {
  if (typeof value !== "string") return object(value);
  try { return object(JSON.parse(value)); } catch { return undefined; }
}

function inferredOriginator(userAgent: string | null) {
  if (!userAgent) return undefined;
  if (/^codex_cli_rs(?:\b|_)/i.test(userAgent)) return "codex_cli_rs";
  if (/^codex desktop(?:\b|\/)/i.test(userAgent)) return "Codex Desktop";
  return undefined;
}

function isCodexMetadata(metadata: JsonObject | undefined) {
  return !!metadata && ["originator", "session_id", "thread_id", "turn_id", "x-codex-window-id", "x-codex-turn-metadata", "x-codex-installation-id"]
    .some((name) => string(metadata[name]));
}

function remapWindowId(value: string, sessionId: string) {
  const separator = value.lastIndexOf(":");
  return separator > 0 ? sessionId + value.slice(separator) : value;
}

function remapTurnMetadata(value: unknown, sessionId: string): unknown {
  const metadata = parsedObject(value);
  if (!metadata) return value;
  const updated: JsonObject = { ...metadata, session_id: sessionId, thread_id: sessionId };
  if (typeof updated.window_id === "string") updated.window_id = remapWindowId(updated.window_id, sessionId);
  else if (typeof updated.window_number === "number") updated.window_id = `${sessionId}:${updated.window_number}`;
  return typeof value === "string" ? JSON.stringify(updated) : updated;
}

function buildTurnMetadata(metadata: JsonObject, sessionId?: string, threadId?: string, windowId?: string) {
  const turn: JsonObject = {};
  const installationId = string(metadata["x-codex-installation-id"]) ?? string(metadata.installation_id);
  if (installationId) turn.installation_id = installationId;
  if (sessionId) turn.session_id = sessionId;
  if (threadId) turn.thread_id = threadId;
  const turnId = string(metadata.turn_id);
  if (turnId) turn.turn_id = turnId;
  const rootTurnId = string(metadata.root_turn_id);
  if (rootTurnId) turn.root_turn_id = rootTurnId;
  if (windowId) turn.window_id = windowId;
  if (typeof metadata.window_number === "number") turn.window_number = metadata.window_number;
  return Object.keys(turn).length ? JSON.stringify(turn) : undefined;
}

export function isCodexRequest(headers: HeadersInit | undefined, payload?: JsonObject | null) {
  const outgoing = new Headers(headers);
  if (outgoing.has("x-codex-window-id") || outgoing.has("x-codex-turn-metadata")) return true;
  const originator = string(outgoing.get("originator")) ?? string(outgoing.get("user-agent"));
  if (/^codex(?:\b|_)/i.test(originator ?? "")) return true;
  return isCodexMetadata(object(payload?.client_metadata));
}

export function completeCodexRequest(headers: HeadersInit | undefined, payload?: JsonObject | null) {
  const outgoing = new Headers(headers);
  if (!isCodexRequest(outgoing, payload)) return outgoing;
  const metadata = object(payload?.client_metadata);
  const sessionId = string(outgoing.get("session-id")) ?? string(outgoing.get("session_id")) ?? string(outgoing.get("x-session-id"))
    ?? string(metadata?.session_id) ?? string(payload?.session_id) ?? string(payload?.prompt_cache_key);
  const threadId = string(outgoing.get("thread-id")) ?? string(outgoing.get("thread_id")) ?? string(outgoing.get("conversation-id"))
    ?? string(outgoing.get("conversation_id")) ?? string(metadata?.thread_id) ?? string(payload?.conversation_id) ?? sessionId;
  const originator = string(outgoing.get("originator")) ?? string(metadata?.originator) ?? inferredOriginator(outgoing.get("user-agent"));
  if (originator && !outgoing.has("originator")) outgoing.set("originator", originator);
  if (sessionId && !outgoing.has("session-id")) outgoing.set("session-id", sessionId);
  if (threadId && !outgoing.has("thread-id")) outgoing.set("thread-id", threadId);
  const windowId = string(outgoing.get("x-codex-window-id")) ?? string(metadata?.["x-codex-window-id"]) ?? string(metadata?.window_id)
    ?? string(parsedObject(metadata?.["x-codex-turn-metadata"])?.window_id) ?? (sessionId ? `${sessionId}:0` : undefined);
  if (windowId && !outgoing.has("x-codex-window-id")) outgoing.set("x-codex-window-id", windowId);
  const clientRequestId = string(outgoing.get("x-client-request-id")) ?? string(metadata?.["x-client-request-id"]) ?? sessionId;
  if (clientRequestId && !outgoing.has("x-client-request-id")) outgoing.set("x-client-request-id", clientRequestId);
  const turnMetadata = string(outgoing.get("x-codex-turn-metadata"))
    ?? string(metadata?.["x-codex-turn-metadata"])
    ?? (metadata?.["x-codex-turn-metadata"] ? JSON.stringify(metadata["x-codex-turn-metadata"]) : undefined)
    ?? buildTurnMetadata(metadata ?? {}, sessionId, threadId, windowId);
  if (turnMetadata && !outgoing.has("x-codex-turn-metadata")) outgoing.set("x-codex-turn-metadata", turnMetadata);
  for (const [name, fallback] of Object.entries(CODEX_DEFAULTS)) {
    if (!outgoing.has(name)) outgoing.set(name, string(metadata?.[name]) ?? fallback);
  }
  if (!outgoing.has("accept")) outgoing.set("accept", payload?.stream === true ? "text/event-stream" : "application/json");
  if (!outgoing.has("content-type")) outgoing.set("content-type", "application/json");
  return outgoing;
}

export function clientSessionKey(headers: Headers, body: JsonObject) {
  const metadata = object(body.metadata), client = object(body.client_metadata);
  const session = SESSION_HEADERS.map((name) => string(headers.get(name))).find(Boolean)
    ?? string(body.session_id) ?? string(metadata?.session_id) ?? string(client?.session_id);
  const thread = THREAD_HEADERS.map((name) => string(headers.get(name))).find(Boolean)
    ?? string(body.conversation_id) ?? string(client?.thread_id);
  const cache = string(body.prompt_cache_key);
  const identity = session ?? thread ?? cache;
  if (!identity) return null;
  // The upstream counts calls per session identity; threads and cache keys
  // inside one session share that budget. These are routing identifiers,
  // never authentication. The caller scopes the record to the actual provider
  // credentials, endpoint and project.
  return hash(JSON.stringify([body.model, identity]));
}

export function mappedRequest(headers: HeadersInit | undefined, payload?: JsonObject | null, sessionId?: string | null) {
  const outgoing = new Headers(headers);
  if (!sessionId) return { headers: outgoing, payload };
  for (const name of sessionHeaderNames) {
    if (outgoing.has(name)) outgoing.set(name, sessionId);
  }
  outgoing.set("session-id", sessionId);
  if (outgoing.has("x-codex-window-id")) outgoing.set("x-codex-window-id", remapWindowId(outgoing.get("x-codex-window-id")!, sessionId));
  if (outgoing.has("x-codex-turn-metadata")) {
    const updated = remapTurnMetadata(outgoing.get("x-codex-turn-metadata")!, sessionId);
    outgoing.set("x-codex-turn-metadata", typeof updated === "string" ? updated : JSON.stringify(updated));
  }
  // The old turn's sticky token must not route a new generation back to it.
  outgoing.delete("x-codex-turn-state");
  if (!payload || typeof payload !== "object") return { headers: outgoing, payload };
  const body = { ...payload };
  for (const field of ["prompt_cache_key", "session_id", "conversation_id"]) {
    if (string(body[field])) body[field] = sessionId;
  }
  if (string(body.metadata?.session_id)) body.metadata = { ...body.metadata, session_id: sessionId };
  const clientMetadata = object(body.client_metadata);
  if (clientMetadata && isCodexRequest(outgoing, body)) {
    const updated: JsonObject = { ...clientMetadata, session_id: sessionId, thread_id: sessionId };
    if (typeof updated["x-codex-window-id"] === "string") updated["x-codex-window-id"] = remapWindowId(updated["x-codex-window-id"], sessionId);
    if (updated["x-codex-turn-metadata"] !== undefined) {
      const value = remapTurnMetadata(updated["x-codex-turn-metadata"], sessionId);
      updated["x-codex-turn-metadata"] = typeof value === "string" ? value : JSON.stringify(value);
    }
    body.client_metadata = updated;
  }
  return { headers: outgoing, payload: body };
}
