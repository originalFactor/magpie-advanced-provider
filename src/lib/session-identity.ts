import { randomUUID } from "node:crypto";
import { arch, release, type } from "node:os";
import { hash } from "./session-store.ts";
import type { RequestIR } from "./gateway-ir.ts";
import type { JsonObject } from "./types.ts";

const SESSION_HEADERS = ["session-id", "session_id", "x-session-id"];
const THREAD_HEADERS = ["thread-id", "thread_id", "conversation-id", "conversation_id", "x-conversation-id"];
export const sessionHeaderNames = new Set([...SESSION_HEADERS, ...THREAD_HEADERS]);
const string = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
const object = (value: unknown): JsonObject | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;

function parsedObject(value: unknown) {
  if (typeof value !== "string") return object(value);
  try { return object(JSON.parse(value)); } catch { return undefined; }
}

function remapWindowId(value: string, sessionId: string) {
  const separator = value.lastIndexOf(":");
  return separator > 0 ? sessionId + value.slice(separator) : value;
}

function remapTurnMetadata(value: unknown, sessionId: string): unknown {
  const metadata = parsedObject(value);
  if (!metadata || metadata.request_kind === "memory") return value;
  const updated: JsonObject = { ...metadata };
  if (string(updated.session_id)) updated.session_id = sessionId;
  if (string(updated.thread_id)) updated.thread_id = sessionId;
  if (typeof updated.window_id === "string") updated.window_id = remapWindowId(updated.window_id, sessionId);
  if (updated.context_window_id) updated.context_window_id = scopedId("window", updated.window_id ?? sessionId);
  return typeof value === "string" ? asciiJSON(updated) : updated;
}

const platform = type() === "Windows_NT" ? "Windows" : type() === "Darwin" ? "Mac OS" : type();
const machine = arch() === "x64" ? "x86_64" : arch() === "arm64" ? "aarch64" : arch();
const codexAgent = `codex_cli_rs/0.179.0 (${platform} ${release()}; ${machine}) ${platform === "Windows" ? "WindowsTerminal" : "unknown"}`;

function uuid7() {
  const time = Date.now().toString(16).padStart(12, "0");
  return time.slice(0, 8) + "-" + time.slice(8) + "-7" + randomUUID().slice(15);
}

function asciiJSON(data: JsonObject) {
  return JSON.stringify(data).replace(/[^\x20-\x7e]/g, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

function turnJSON(turn: JsonObject, header = false) {
  const copy = { ...turn };
  if (header) delete copy.tool_namespaces_info;
  for (const key of ["predecessor_response_ids", "sampling_request_id", "workspaces"]) {
    const json = asciiJSON(copy);
    if (json.length <= 8096) return json;
    delete copy[key];
  }
  return asciiJSON(copy);
}

const agentHeaders = ["x-openai-subagent", "x-codex-parent-thread-id", "x-openai-memgen-request", "x-codex-guardian"];
const turnHeader = "x-codex-turn-metadata";

function subagentInfo(headers: Headers, body: JsonObject) {
  const client = object(body.client_metadata);
  const turn = parsedObject(headers.get(turnHeader));
  const nested = parsedObject(client?.[turnHeader]);
  const marked = agentHeaders.some(name => headers.has(name)) || [client, turn, nested].some(data => data && (
    agentHeaders.some(name => data[name] != null) || data.subagent_kind || data.parent_thread_id || data.parent_turn_id
    || data.parent_response_id || string(data.agent_name)?.startsWith("/root/")
    || ["subagent", "guardian_review", "memory_consolidation"].includes(data.thread_source)
    || (string(data.thread_id) && string(data.session_id) && data.thread_id !== data.session_id)
  ));
  if (!marked && !(Array.isArray(body.input) && body.input.some((item: JsonObject) => item?.type === "agent_message"))) return;
  const thread = THREAD_HEADERS.map(name => string(headers.get(name))).find(Boolean)
    ?? string(client?.thread_id) ?? string(turn?.thread_id) ?? string(nested?.thread_id)
    ?? (string(headers.get("x-codex-window-id")) ?? string(client?.["x-codex-window-id"]))?.replace(/:\d+$/, "")
    ?? string(headers.get("x-client-request-id"));
  const session = SESSION_HEADERS.map(name => string(headers.get(name))).find(Boolean)
    ?? string(client?.session_id) ?? string(turn?.session_id) ?? string(nested?.session_id)
    ?? string(body.session_id) ?? string(body.metadata?.session_id) ?? string(body.prompt_cache_key);
  return { thread, session };
}

function withoutLineage(data: JsonObject) {
  const clean = { ...data };
  for (const name of [...agentHeaders, "subagent_kind", "thread_source", "parent_thread_id", "root_thread_id",
    "parent_turn_id", "root_turn_id", "agent_id", "agent_nickname", "agent_role", "agent_path", "forked_from_id",
    "agent_name", "parent_response_id", "guardian_recorded_items", "guardian_credits_requested", "turn_trigger",
    "forked_from_thread_id", "forked_from_ordinal_exclusive", "sampling_request_id", "predecessor_response_ids",
    "context_window_id", "ws_request_header_oai_client_session", "x-client-request-id", "x-codex-turn-state"]) delete clean[name];
  if (["warm_fork", "cold_fork"].includes(clean.history_initialization)) delete clean.history_initialization;
  return clean;
}

// UUIDv8 with a stable, provider/credential-scoped identity across restarts.
function scopedId(scope: string, identity: string) {
  const bytes = Buffer.from(hash(JSON.stringify([scope, identity])).slice(0, 32), "hex");
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function detachSubagent(headers: Headers, body: JsonObject, scope: string) {
  const agent = subagentInfo(headers, body);
  if (!agent) return;
  const identity = agent.thread ?? agent.session;
  const id = identity ? scopedId("subagent:" + scope, identity) : uuid7();
  for (const name of agentHeaders) headers.delete(name);
  const turn = parsedObject(headers.get(turnHeader));
  if (turn) headers.set(turnHeader, turnJSON(withoutLineage(turn), true));
  else headers.delete(turnHeader);
  headers.set("thread-id", id);
  headers.set("x-client-request-id", id);
  const client = object(body.client_metadata);
  if (client) {
    const clean = withoutLineage(client);
    const nested = parsedObject(clean[turnHeader]);
    if (nested) {
      const stripped = withoutLineage(nested);
      clean[turnHeader] = turnJSON(stripped);
      if (!turn) headers.set(turnHeader, turnJSON(stripped, true));
    }
    else delete clean[turnHeader];
    if (typeof clean.window_id === "string") clean.window_id = remapWindowId(clean.window_id, id);
    body.client_metadata = { ...clean, session_id: id, thread_id: id };
  }
  if (body.thread_id !== undefined) body.thread_id = id;
  if (body.prompt_cache_key !== undefined) body.prompt_cache_key = id;
  const mapped = mappedRequest(headers, body, id);
  return { headers: mapped.headers, body: mapped.payload! };
}

export interface IdentityPolicy {
  stripSubagent?: boolean;
  useCodexHeaders?: boolean;
}

export type HeaderOverrides = Map<string, string | null>;

export function applyHeaderOverrides(headers: Headers, changes?: HeaderOverrides) {
  changes?.forEach((value, key) => value === null ? headers.delete(key) : headers.set(key, value));
}

const identifier = (value: unknown) => typeof value === "string" && /^[!-~]{1,256}$/.test(value) ? value : undefined;

// Produce a candidate-local Responses identity. Only the projection layer decides
// which of the Responses fields can travel on the selected upstream protocol.
export function identityIR(ir: RequestIR, policy: IdentityPolicy, scope: string, kind: "turn" | "compaction" = "turn") {
  let headers = new Headers(ir.headers), body = { ...ir.wire };
  const responseFields: JsonObject = {};
  const overrides: HeaderOverrides = new Map();
  const detached = policy.stripSubagent && detachSubagent(headers, body, scope);
  if (detached) {
    ({ headers, body } = detached);
    responseFields.prompt_cache_key = headers.get("session-id");
    if (ir.source === "responses") body.prompt_cache_key = responseFields.prompt_cache_key;
    for (const key of [...agentHeaders, "x-codex-turn-state", turnHeader]) overrides.set(key, headers.get(key));
    for (const key of [...sessionHeaderNames, "x-client-request-id", "x-codex-window-id"])
      overrides.set(key, headers.get(key));
  }
  if (policy.useCodexHeaders) {
    const client = { ...object(body.client_metadata) };
    const turn: JsonObject = { ...parsedObject(headers.get(turnHeader)), ...parsedObject(client[turnHeader]) };
    const thread = THREAD_HEADERS.map(name => identifier(headers.get(name))).find(Boolean)
      ?? identifier(client.thread_id) ?? identifier(turn.thread_id) ?? identifier(body.conversation_id) ?? identifier(body.conversation);
    const session = SESSION_HEADERS.map(name => identifier(headers.get(name))).find(Boolean)
      ?? identifier(client.session_id) ?? identifier(body.session_id) ?? identifier(body.metadata?.session_id)
      ?? identifier(turn.session_id) ?? thread ?? identifier(body.prompt_cache_key) ?? uuid7();
    const threadId = thread ?? session;
    const window = client.window_number ?? turn.window_number
      ?? Number(/:(\d+)$/.exec(string(client["x-codex-window-id"]) ?? string(turn.window_id) ?? "")?.[1]);
    const windowNumber = Number.isSafeInteger(window) && window >= 0 ? window : 0;
    const windowId = threadId + ":" + windowNumber;
    const installation = identifier(client["x-codex-installation-id"]) ?? identifier(turn.installation_id) ?? scopedId("installation", scope);
    const turnId = kind === "compaction" ? uuid7() : identifier(client.turn_id) ?? identifier(turn.turn_id) ?? uuid7();
    const requestKind = kind === "compaction" ? kind : body.generate === false ? "prewarm"
      : ["memory", "compaction", "prewarm"].includes(turn.request_kind) ? turn.request_kind : "turn";
    Object.assign(turn, { request_kind: requestKind, turn_id: turnId });
    if (requestKind === "memory") {
      for (const key of ["installation_id", "session_id", "thread_id", "agent_name", "window_id", "window_number", "context_window_id"]) delete turn[key];
    } else {
      Object.assign(turn, { installation_id: installation, session_id: session, thread_id: threadId,
        window_id: windowId, window_number: windowNumber, context_window_id: identifier(turn.context_window_id) ?? scopedId("window", windowId) });
      const subagent = identifier(client["x-openai-subagent"]) ?? identifier(headers.get("x-openai-subagent"));
      const parent = identifier(client["x-codex-parent-thread-id"]) ?? identifier(headers.get("x-codex-parent-thread-id")) ?? identifier(turn.parent_thread_id);
      if (subagent) {
        client["x-openai-subagent"] = subagent;
        overrides.set("x-openai-subagent", subagent);
      }
      if (parent) overrides.set("x-codex-parent-thread-id", parent);
      if (parent) client["x-codex-parent-thread-id"] = turn.parent_thread_id = parent;
      if (subagent === "collab_spawn") turn.subagent_kind = "thread_spawn";
      if (turn.subagent_kind || parent || subagent || threadId !== session) turn.thread_source ??= "subagent";
      else {
        turn.agent_name ??= "/root";
        turn.thread_source ??= "user";
      }
      for (const key of ["parent_turn_id", "root_turn_id"]) if (client[key] ?? turn[key]) client[key] = turn[key] = client[key] ?? turn[key];
    }
    delete client["x-codex-cyber-fallback"];
    delete client["x-codex-ws-stream-request-start-ms"];
    Object.assign(client, { originator: "codex_cli_rs", "x-codex-installation-id": installation,
      session_id: session, thread_id: threadId, turn_id: turnId, "x-codex-window-id": windowId, [turnHeader]: turnJSON(turn) });
    Object.assign(responseFields, { client_metadata: client, prompt_cache_key: string(body.prompt_cache_key) ?? session,
      store: false, tool_choice: ir.wire.tool_choice ?? "auto",
      include: [...new Set([...(Array.isArray(body.include) ? body.include : []),
        ...(ir.generation.logprobs === true ? ["message.output_text.logprobs"] : []), "reasoning.encrypted_content"])] });
    if (body.service_tier === "fast") responseFields.service_tier = "priority";
    if (body.service_tier === "default" || headers.get("x-codex-guardian") === "reviewer") {
      delete body.service_tier;
      delete responseFields.service_tier;
    }
    if (body.generate === true) delete body.generate;
    if (body.prompt_cache_options?.ttl && !["30m", "12h"].includes(body.prompt_cache_options.ttl)) {
      const { ttl, ...options } = body.prompt_cache_options;
      if (Object.keys(options).length) body.prompt_cache_options = options;
      else delete body.prompt_cache_options;
    }
    const lite = headers.get("x-openai-internal-codex-responses-lite") === "true" || client.ws_request_header_x_openai_internal_codex_responses_lite === "true";
    if (lite) Object.assign(responseFields, { parallel_tool_calls: false, reasoning: { ...body.reasoning, context: "all_turns" } });
    if (ir.generation.format?.type === "json_schema") responseFields.text = { ...body.text,
      ...(ir.generation.verbosity !== undefined ? { verbosity: ir.generation.verbosity } : {}),
      format: { ...ir.generation.format, name: "codex_output_schema" } };
    if (body.stream_options && ir.source === "responses") responseFields.stream_options = { reasoning_summary_delivery: "sequential_cutoff" };
    for (const [key, value] of Object.entries({
      originator: "codex_cli_rs", "user-agent": codexAgent, "session-id": session, "thread-id": threadId,
      "x-client-request-id": threadId, "x-codex-window-id": windowId, [turnHeader]: turnJSON(turn, true),
      "x-codex-exclude": "tools", "x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
      accept: ir.stream ? "text/event-stream" : "application/json", "content-type": "application/json",
      "openai-beta": null, "x-responsesapi-include-timing-metrics": null,
    })) overrides.set(key, value);
    applyHeaderOverrides(headers, overrides);
    if (ir.source === "responses") Object.assign(body, responseFields);
  }
  return { body, headers, overrides, responseFields };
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
  const linked = outgoing.has("thread-id") && outgoing.get("x-client-request-id") === outgoing.get("thread-id");
  for (const name of sessionHeaderNames) {
    if (outgoing.has(name)) outgoing.set(name, sessionId);
  }
  if (linked)
    outgoing.set("x-client-request-id", sessionId);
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
  if (clientMetadata) {
    const updated = { ...clientMetadata };
    if (string(updated.session_id)) updated.session_id = sessionId;
    if (string(updated.thread_id)) updated.thread_id = sessionId;
    if (typeof updated.window_id === "string") updated.window_id = remapWindowId(updated.window_id, sessionId);
    delete updated["x-codex-turn-state"];
    if (typeof updated["x-codex-window-id"] === "string") updated["x-codex-window-id"] = remapWindowId(updated["x-codex-window-id"], sessionId);
    if (updated["x-codex-turn-metadata"] !== undefined) {
      const value = remapTurnMetadata(updated["x-codex-turn-metadata"], sessionId);
      updated["x-codex-turn-metadata"] = typeof value === "string" ? value : JSON.stringify(value);
    }
    body.client_metadata = updated;
  }
  return { headers: outgoing, payload: body };
}
