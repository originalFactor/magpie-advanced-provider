import { createHash } from "node:crypto";
import { applyAgentHandoff, estimateTokenCount, hasPendingTools, mergedHistory, prependHistory, userTurn } from "./core.ts";
import { hash, PREFIX_TTL_MS, type SessionStore } from "./session-store.ts";
import type { Policy } from "./core.ts";
import type { JsonObject, Protocol } from "./types.ts";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  const fields = value as JsonObject;
  return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, canonical(fields[key])]));
}

function normalizedHistoryItem(item: JsonObject) {
  const result = { ...item };
  const type = result.type ?? (result.role ? "message" : undefined);
  // SDKs may omit response envelope IDs/status when replaying full history.
  // Preserve semantic references (call_id, item_reference.id) and all opaque
  // contents; arbitrary unknown item fields are never stripped.
  if (["message", "reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "tool_search_call", "tool_search_output", "compaction"].includes(type)) {
    delete result.id; delete result.status;
    result.type = type;
  }
  if (type === "reasoning" && result.content === null) delete result.content;
  if (type === "message" && typeof result.content === "string") {
    result.content = [{ type: result.role === "assistant" ? "output_text" : "input_text", text: result.content }];
  }
  if (type === "message" && Array.isArray(result.content)) {
    result.content = result.content.map((part: JsonObject) => {
      if (part?.type !== "output_text" || !Array.isArray(part.annotations) || part.annotations.length) return part;
      const { annotations, ...rest } = part;
      return rest;
    });
  }
  return result;
}

export function inputDigest(item: JsonObject) {
  return hash(JSON.stringify(canonical(normalizedHistoryItem(item).content ?? null)));
}

export function historyPrefixHash(body: JsonObject, items: JsonObject[], policy: Policy, count = items.length, summaryScope: string | null = null) {
  // A cached native item is valid only under the same model/configuration.
  // Account, endpoint and project isolation is provided by the store namespace.
  const { diagnostics: _diagnostics, sessionRotationNotice: _rotationNotice, compactionNotice: _compactionNotice, ...cachePolicy } = policy;
  const digest = createHash("sha256").update(JSON.stringify(canonical({ model: body.model, instructions: body.instructions,
    tools: body.tools, reasoning: body.reasoning, text: body.text, system: body.system, thinking: body.thinking,
    tool_choice: body.tool_choice, response_format: body.response_format, output_config: body.output_config, policy: cachePolicy,
    ...(summaryScope ? { summaryProvider: summaryScope } : {}),
    compactionStrategy: "boundary-v1" })));
  for (let i = 0; i < count; i++) digest.update(JSON.stringify(canonical(normalizedHistoryItem(items[i]))));
  return digest.digest("hex");
}

interface HandoffBoundary { count: number; digest: string }
export interface HandoffState {
  last: HandoffBoundary & { inputTokens?: number; rotated: boolean };
  note?: HandoffBoundary & { text: string };
}

// Match the client's original history, even when the upstream received a shorter replay.
export function planHandoff(body: JsonObject, original: JsonObject[], effective: JsonObject[], protocol: Protocol,
  policy: Policy, scope: string | null, state: HandoffState | undefined, calls: number, limit?: number) {
  const settings = policy.handoff;
  if (!settings?.enabled) return;
  const digests = new Map<number, string>();
  function digest(count: number) {
    const cached = digests.get(count);
    if (cached) return cached;
    const value = historyPrefixHash(body, original, policy, count, scope);
    digests.set(count, value);
    return value;
  }
  const matches = (entry: HandoffBoundary) => Number.isSafeInteger(entry.count) && entry.count > 0
    && entry.count <= original.length && digest(entry.count) === entry.digest;
  const last = state?.last && matches(state.last) ? state.last : undefined;
  const repeated = last?.count === original.length && last.rotated;
  const agent = settings.mode === "agent";
  const pending = (agent || settings.waitForToolCompletion !== false) && hasPendingTools(effective, protocol, true);
  const blocked = pending || repeated;
  const note = agent && state?.note && typeof state.note.text === "string" && state.note.text.trim() && matches(state.note)
    ? state.note : undefined;
  let tokens = 0;
  if (settings.tokenThreshold) {
    tokens = last?.inputTokens && Number.isSafeInteger(last.inputTokens) && last.inputTokens > 0
      ? last.inputTokens + (last.count < original.length ? estimateTokenCount(original.slice(last.count)) : 0)
      : estimateTokenCount(effective);
  }
  const due = !blocked && ((limit !== undefined && calls >= limit) || (settings.tokenThreshold !== undefined && tokens >= settings.tokenThreshold));
  const nextCall = due ? 1 : calls + 1;
  const prepare = agent && !blocked && (due || !note) && (
    (limit !== undefined && nextCall >= Math.min(settings.prepareRequests ?? limit, limit))
    || (!due && settings.tokenThreshold !== undefined && tokens >= (settings.prepareTokens ?? settings.tokenThreshold * 0.9)));
  const input = due && note && note.count < original.length ? applyAgentHandoff(original, note.count, note.text) : undefined;
  return {
    blocked, due, prepare, input,
    commit(rotated: boolean, inputTokens?: number, text?: string, stored = original): HandoffState {
      const boundary = stored === original ? { count: original.length, digest: digest(original.length) }
        : { count: stored.length, digest: historyPrefixHash(body, stored, policy, stored.length, scope) };
      return {
        last: { ...boundary, rotated: rotated || repeated, inputTokens },
        note: text ? { ...boundary, text } : rotated ? undefined : note,
      };
    },
  };
}

interface PrefixRecord {
  count: number;
  digest: string;
  input: JsonObject[];
  background?: string | JsonObject[];
  affinityKey?: string;
  expiresAt: number;
  requestLength: number;
}

export function historyCache(store: SessionStore, namespace: string, sessionKey: string | null, body: JsonObject,
  original: JsonObject[], protocol: Protocol, policy: Policy, scope: string | null) {
  const id = sessionKey ?? "anonymous";
  const digest = (count: number) => historyPrefixHash(body, original, policy, count, scope);
  return {
    async replay(affinityKey?: string) {
      await store.cleanupPrefixes();
      const record = await store.get<PrefixRecord>(namespace, "prefix", id);
      if (!record || record.expiresAt <= Date.now() || record.affinityKey !== affinityKey) return;
      const { count, input, background } = record;
      if (!Number.isSafeInteger(count) || count <= 0 || count > original.length || !Array.isArray(input)
        || !Number.isFinite(record.expiresAt) || digest(count) !== record.digest) return;
      const tail = original.slice(count);
      if (background !== undefined) {
        if (typeof background !== "string" && !Array.isArray(background)) return;
        const first = userTurn(tail[0], protocol) && prependHistory(tail[0], background, protocol);
        if (first) tail[0] = first;
        else input.push({ role: "user", content: background });
      }
      return { input: [...input, ...tail], count, replayed: original.length <= record.requestLength };
    },
    async save(items: JsonObject[], affinityKey?: string) {
      // Compaction preserves the untouched suffix by reference, even after multiple
      // passes. Count backwards in the client's original history, not the shorter replay.
      let count = original.length, end = items.length;
      while (count && end && original[count - 1] === items[end - 1]) { count--; end--; }
      const merged = end && mergedHistory.get(items[end - 1]);
      let background: PrefixRecord["background"];
      if (merged && merged.original === original[count - 1]) {
        background = merged.content;
        count--;
        end--;
      }
      if (!count) return;
      const record: PrefixRecord = { count, digest: digest(count), input: items.slice(0, end), background,
        affinityKey, expiresAt: Date.now() + PREFIX_TTL_MS, requestLength: original.length };
      await store.put(namespace, "prefix", id, record);
    },
  };
}
