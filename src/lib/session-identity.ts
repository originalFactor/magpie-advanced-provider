import { hash } from "./session-store.ts";
import type { JsonObject } from "./types.ts";

const SESSION_HEADERS = ["session-id", "session_id", "x-session-id"];
const THREAD_HEADERS = ["thread-id", "thread_id", "conversation-id", "conversation_id", "x-conversation-id"];
const string = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;

export function clientSessionKey(headers: Headers, body: JsonObject) {
  const session = SESSION_HEADERS.map((name) => string(headers.get(name))).find(Boolean)
    ?? string(body.session_id) ?? string(body.metadata?.session_id);
  const thread = THREAD_HEADERS.map((name) => string(headers.get(name))).find(Boolean) ?? string(body.conversation_id);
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
  for (const name of [...SESSION_HEADERS, ...THREAD_HEADERS]) {
    if (outgoing.has(name)) outgoing.set(name, sessionId);
  }
  outgoing.set("session-id", sessionId);
  outgoing.set("session_id", sessionId);
  // The old turn's sticky token must not route a new generation back to it.
  outgoing.delete("x-codex-turn-state");
  if (!payload || typeof payload !== "object") return { headers: outgoing, payload };
  const body = { ...payload };
  for (const field of ["prompt_cache_key", "session_id", "conversation_id"]) {
    if (string(body[field])) body[field] = sessionId;
  }
  if (string(body.metadata?.session_id)) body.metadata = { ...body.metadata, session_id: sessionId };
  return { headers: outgoing, payload: body };
}
