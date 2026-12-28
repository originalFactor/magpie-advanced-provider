import { packContent } from "./summary-input.ts";
import type { JsonObject, Protocol } from "./types.ts";

export type CompactionFormat = "line" | "dialogue" | "newSession";

export interface HandoffPolicy {
  enabled?: boolean;
  mode?: "agent" | "summary";
  prepareRequests?: number;
  requestThreshold?: number;
  prepareTokens?: number;
  tokenThreshold?: number;
  fallback?: "pack";
  waitForToolCompletion?: boolean;
  preserveClientSession?: true;
  persistState?: true;
  handoffRequests?: number;
  handoffTokens?: number;
}

export interface Policy {
  [setting: string]: unknown;
  id?: string;
  enabled?: boolean;
  protocol?: Protocol;
  compactionMode?: "off" | "responses" | "model" | "pack";
  messageLimitFormat?: "line" | "dialogue";
  sessionRotationFormat?: CompactionFormat | "off";
  sessionRotationNotice?: boolean;
  maxMessages?: number;
  compactionTargetRatio?: number;
  maxRetainedRatio?: number;
  postCompactionInput?: boolean | string;
  postCompactionEvents?: ("compaction" | "sessionRotation")[];
  enablePack?: boolean;
  compactionNotice?: boolean;
  contextWindowPrompt?: boolean | string;
  handoff?: HandoffPolicy;
  diagnostics?: boolean;
  enableAlphaSearch?: boolean;
  enableSearch?: boolean;
  enableImageReadTool?: boolean;
  http1Only?: boolean;
  rejectUnauthorized?: boolean;
  stateful?: {
    enabled?: boolean;
    url: string;
    apiKeyEnv?: string;
    identityHeaders?: string[];
    allowUnauthenticated?: boolean;
    maxRequests?: number;
    timeoutMs?: number;
  };
  responses?: { enabled?: boolean; maxInputChars?: number; timeoutMs?: number };
  summary?: {
    enabled?: boolean;
    useCurrentModel?: boolean;
    provider?: string;
    model?: string;
    prompt?: string;
    maxInputChars?: number;
    maxTokens?: number;
    timeoutMs?: number;
  };
}

export type StatefulPolicy = Policy & { stateful: NonNullable<Policy["stateful"]> };
export interface PolicyOptions { providers?: Record<string, number | Policy> }
export type HistoryProtocol = Protocol | "gemini";

export interface History {
  key: "input" | "messages" | "contents";
  items: JsonObject[];
  start: number;
}

export interface CompactionPlan extends History {
  prefix: JsonObject[];
  tail: JsonObject[];
  partialTurn?: true;
  forced?: true;
}

type ToolEvent = [direction: 1 | -1, id: string | undefined];

export function handoffSettings(value?: HandoffPolicy) {
  if (!value?.enabled) return;
  return {
    ...value,
    requestThreshold: value.requestThreshold ?? value.handoffRequests,
    tokenThreshold: value.tokenThreshold ?? value.handoffTokens,
  };
}

export function summaryRotation(config: Pick<Policy, "sessionRotationFormat" | "handoff">, maxRequests?: number) {
  if (config.handoff?.enabled) {
    if (config.handoff.mode === "agent") return;
    return rotationCompactionFormat(config) ?? "newSession";
  }
  return maxRequests ? config.sessionRotationFormat : undefined;
}

// Pure counting and safe-cut planning, used by the Provider transport.
export function policies(options: PolicyOptions) {
  return Object.entries(options.providers ?? {}).flatMap<[string, Policy]>(([id, value]) => {
    const p: Policy = typeof value === "number" ? { maxMessages: value } : value;
    if (p.enabled === false) return [];
    // Retired settings do not select strategies or trigger compaction anymore.
    const { mode: _mode, maxTurns: _maxTurns, keepTurns: _keepTurns, ...settings } = p;
    const handoff = handoffSettings(p.handoff);
    const sessionRotationFormat = handoff ? summaryRotation(p) : p.sessionRotationFormat;
    return [[id, {
      ...settings,
      handoff,
      sessionRotationFormat,
      maxMessages: p.compactionMode === "off" ? undefined : p.maxMessages || undefined,
      enablePack: p.enablePack ?? true,
      ...(p.stateful ? { stateful: { ...p.stateful, maxRequests: p.stateful.maxRequests === 0 ? undefined : p.stateful.maxRequests } } : {}),
    }]];
  });
}

/** Estimate the input token count from serialized JSON for proactive handoff thresholds. */
export function estimateTokenCount(items: JsonObject[]) {
  return Math.ceil(JSON.stringify(items).length / 4);
}

export function rotationCompactionFormat(policy: Pick<Policy, "sessionRotationFormat">): CompactionFormat | undefined {
  return policy.sessionRotationFormat === "off" ? undefined : policy.sessionRotationFormat;
}

export function history(body: JsonObject, protocol: HistoryProtocol): History | null {
  if (body.previous_response_id || body.conversation) return null;
  const key = ({ chat: "messages", anthropic: "messages", responses: "input", gemini: "contents" } as const)[protocol];
  if (!key || !Array.isArray(body[key])) return null;
  const items: JsonObject[] = body[key];
  let start = 0;
  while (start < items.length && ["system", "developer"].includes(items[start]?.role)) start++;
  // Moving instructions across conversation boundaries can change their meaning.
  if (protocol !== "responses" && items.slice(start).some(isInstruction)) return null;
  if (items.some((x) => !x || typeof x !== "object" || Array.isArray(x))) return null;
  return { key, items, start };
}

export function isInstruction(item: JsonObject) {
  return ["system", "developer"].includes(item?.role) && [undefined, "message"].includes(item.type);
}

function blocks(item: JsonObject, protocol: HistoryProtocol): unknown {
  return protocol === "gemini" ? item.parts : item.content;
}

export function userTurn(item: JsonObject, protocol: HistoryProtocol) {
  if (item?.role !== "user") return false;
  const content = blocks(item, protocol);
  // Anthropic/Gemini encode tool replies as user messages. These are not new turns.
  return !Array.isArray(content) || !content.some((b) => b?.type === "tool_result" || b?.functionResponse);
}

export function counts(items: JsonObject[], protocol: HistoryProtocol) {
  return { messages: items.length, turns: items.filter((x) => userTurn(x, protocol)).length };
}

export function within(items: JsonObject[], protocol: HistoryProtocol, policy: Policy) {
  return policy.maxMessages === undefined || items.length <= policy.maxMessages;
}

function toolEvents(item: JsonObject, protocol: HistoryProtocol): ToolEvent[] {
  if (protocol === "chat") {
    const calls: ToolEvent[] = (item.tool_calls ?? []).map((c: JsonObject) => [1, c.id]);
    if (item.function_call) calls.push([1, `legacy:${item.function_call.name}`]);
    if (item.role === "tool") calls.push([-1, item.tool_call_id]);
    if (item.role === "function") calls.push([-1, `legacy:${item.name}`]);
    return calls;
  }
  if (protocol === "responses") {
    if (["function_call", "custom_tool_call", "tool_search_call", "computer_call"].includes(item.type)) return [[1, item.call_id]];
    if (["function_call_output", "custom_tool_call_output", "tool_search_output", "computer_call_output"].includes(item.type)) return [[-1, item.call_id]];
    return [];
  }
  const content = blocks(item, protocol);
  if (!Array.isArray(content)) return [];
  return content.flatMap<ToolEvent>((b) => {
    if (b.type === "tool_use") return [[1, b.id]];
    if (b.type === "tool_result") return [[-1, b.tool_use_id]];
    if (b.functionCall) return [[1, b.functionCall.id ?? b.functionCall.name]];
    if (b.functionResponse) return [[-1, b.functionResponse.id ?? b.functionResponse.name]];
    return [];
  });
}

// Only transparent content can be serialized into historical JSON.
export function textOnly(item: JsonObject, protocol: HistoryProtocol, multimodal = false) {
  if (protocol === "responses" && ![undefined, "message", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"].includes(item.type)) return false;
  const check = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return true;
    if (Array.isArray(value)) return value.every(check);
    const v = value as JsonObject;
    if (v.encrypted_content || v.encrypted_output || v.thoughtSignature || v.thought_signature) return false;
    if (multimodal && ["image_url", "input_image", "image", "input_audio", "input_file", "file", "document", "video_url"].includes(v.type)) return true;
    if (v.encrypted_content || v.image_url || v.inlineData || v.inline_data || v.fileData || v.file_data || v.thoughtSignature || v.thought_signature) return false;
    if (v.type && !["message", "text", "input_text", "output_text", "tool_use", "tool_result", "function", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"].includes(v.type)) return false;
    // Anthropic cache_control is a cache hint, not opaque conversation data.
    return Object.entries(v).every(([key, value]) => key === "cache_control" || check(value));
  };
  // Function argument/output strings are preserved verbatim, not parsed.
  return check(item);
}

function updatePending(pending: Map<string | undefined, number>, events: ToolEvent[]) {
  let valid = true;
  for (const [direction, id] of events) {
    const count = (pending.get(id) ?? 0) + direction;
    if (!id || count < 0) valid = false;
    if (count > 0) pending.set(id, count);
    else pending.delete(id);
  }
  return valid;
}

export function hasPendingTools(items: JsonObject[], protocol: HistoryProtocol, requirePairs = false) {
  const pending = new Map<string | undefined, number>();
  for (const item of items) {
    const valid = updatePending(pending, toolEvents(item, protocol));
    if (requirePairs && !valid) return true;
  }
  return pending.size > 0;
}

export function responseSummaryRanges(prefix: JsonObject[], maxInputChars: number, sameProvider: boolean) {
  const ranges: { start: number; end: number }[] = [];
  const pending = new Map<string | undefined, number>();
  const limit = maxInputChars || Infinity;
  let start = 0, batchStart = 0, chars = 1;
  for (let i = 0; i < prefix.length; i++) {
    const item = prefix[i];
    if (!updatePending(pending, toolEvents(item, "responses"))) return [];
    if (pending.size || item.type === "reasoning") continue;
    const batch = prefix.slice(batchStart, i + 1);
    const pinned = batch.some(x => isInstruction(x) || x.type === "configuration_update" || x.type === "additional_tools"
      || (!sameProvider && !textOnly(x, "responses", true)));
    // Each batch contributes its JSON contents and one array delimiter.
    const length = maxInputChars && !pinned ? JSON.stringify(batch).length - 1 : 0;
    if (pinned || chars + length > limit) {
      if (batchStart > start) ranges.push({ start, end: batchStart });
      start = pinned || 1 + length > limit ? i + 1 : batchStart;
      chars = 1;
    }
    if (start <= i) chars += length;
    batchStart = i + 1;
  }
  if (start < batchStart) ranges.push({ start, end: batchStart });
  return ranges;
}

function packableItems(items: JsonObject[], protocol: HistoryProtocol, multimodal = true) {
  const packable = items.map((item) => textOnly(item, protocol, multimodal) && !isInstruction(item));
  const pending = new Map<string | undefined, number>();
  let start = 0, opaque = false;
  for (let i = 0; i < items.length; i++) {
    if (!pending.size) { start = i; opaque = false; }
    updatePending(pending, toolEvents(items[i], protocol));
    opaque ||= !packable[i];
    // Never serialize a call while retaining its opaque result (or vice versa).
    if (opaque && (!pending.size || i === items.length - 1)) packable.fill(false, start, i + 1);
  }
  return packable;
}

export function agentHandoffText(item?: JsonObject) {
  if (item?.role !== "assistant" || (item.status ?? "completed") !== "completed") return;
  const text = Array.isArray(item.content) ? item.content
    .filter((part: JsonObject) => part?.type === "output_text" && typeof part.text === "string")
    .map((part: JsonObject) => part.text).join("") : item.content;
  if (typeof text !== "string") return;
  const note = /<HANDOFF\.md>([\s\S]*?)<\/HANDOFF\.md>\s*$/.exec(text)?.[1].trim();
  if (note && note.length <= 16384 && !note.includes("<HANDOFF.md>")) return note;
}

export function applyAgentHandoff(items: JsonObject[], count: number, note: string) {
  const prefix = items.slice(0, count);
  const goal = prefix.findIndex(item => userTurn(item, "responses"));
  const covered = packableItems(prefix, "responses", false);
  const retained = prefix.filter((_, index) => index === goal || !covered[index]);
  const tail = items.slice(count);
  const reply = tail.findIndex(item => item.type !== "reasoning");
  if (reply >= 0 && agentHandoffText(tail[reply]) === note) {
    // Include the echoed note in the cached prefix so an edited reply invalidates it.
    tail[reply] = { ...tail[reply] };
    return [...retained, ...tail];
  }
  return [...retained, { role: "assistant", content: "HANDOFF.md\n" + note }, ...tail];
}

export function plan(body: JsonObject, protocol: HistoryProtocol, policy: Policy, native = false, reserve = 0, force = false,
  protectedItems = 0, multimodal = false, fullHistory = false, strategy: "text" | "pack" | "summary" = "text",
  format?: CompactionFormat): (CompactionPlan & { cut: number }) | null {
  const h = history(body, protocol);
  if (!h || policy.maxMessages === undefined || (!force && within(h.items, protocol, policy))) return null;
  const pending = new Map<string | undefined, number>();
  let valid = true, safeText = true;
  const wholeCuts: number[] = [], partialCuts: number[] = [];
  const packable = strategy === "pack" ? packableItems(h.items, protocol) : null;
  const sizes: number[] = [];
  if (packable) {
    let size = 0;
    for (let i = h.start; i < h.items.length; i++) {
      sizes[i] = size;
      if (!packable[i] || i === h.start || !packable[i - 1]) size++;
    }
  }
  const fits = (cut: number, limit = policy.maxMessages!) => {
    const user = userTurn(h.items[cut], protocol);
    const merge = user && packable?.[cut - 1] && packable[cut];
    const separateSummary = !native && !packable && (format || !user);
    const summarySize = separateSummary ? (format === "dialogue" ? 2 : 1) : 0;
    if (cut - h.start <= summarySize) return false;
    return h.start + reserve + (sizes[cut] ?? 0) + h.items.length - cut + summarySize - (merge ? 1 : 0) <= limit;
  };
  for (let cut = h.start; cut < h.items.length; cut++) {
    const item = h.items[cut];
    if (cut > h.start && h.items.length - cut >= protectedItems && pending.size === 0 && valid && (native || strategy === "pack" || safeText)) {
      if (userTurn(item, protocol) && fits(cut)) wholeCuts.push(cut);
      // Keep reasoning, calls and parallel outputs together. A completed
      // assistant reply can also split a long turn when resuming work.
      const afterTools = toolEvents(h.items[cut - 1], protocol).some(([direction]) => direction === -1);
      const afterReply = policy.postCompactionInput && h.items[cut - 1].role === "assistant";
      if (!userTurn(item, protocol) && (afterTools || afterReply) && fits(cut)) {
        partialCuts.push(cut);
      }
    }
    safeText = safeText && (strategy === "summary" || textOnly(item, protocol, multimodal)) && !isInstruction(item);
    valid = valid && updatePending(pending, toolEvents(item, protocol));
  }
  // Prefer a whole turn when it leaves enough headroom.
  const target = Math.max(1, Math.floor(policy.maxMessages * (policy.compactionTargetRatio ?? 0.5)));
  let wholeTarget = fullHistory ? undefined : wholeCuts.find((i) => fits(i, target));
  // Native results are opaque. Keep a complete recent exchange alongside them when it fits.
  if (native && format === "dialogue" && !fullHistory && wholeCuts.length >= 2) {
    wholeTarget = Math.min(wholeTarget ?? Infinity, wholeCuts.at(-2)!);
  }
  const partialTarget = fullHistory ? undefined : partialCuts.find((i) => fits(i, target));
  const whole = wholeTarget !== undefined || (partialTarget === undefined && (wholeCuts.at(-1) ?? -1) >= (partialCuts.at(-1) ?? -1));
  const cut = whole ? wholeTarget ?? wholeCuts.at(-1) : partialTarget ?? partialCuts.at(-1);
  return cut === undefined ? null : { ...h, cut, prefix: h.items.slice(h.start, cut), tail: h.items.slice(cut),
    ...(whole ? {} : { partialTurn: true }) };
}

export function packedText(prefix: JsonObject[], summary?: string) {
  const content = summary ?? JSON.stringify(prefix);
  return "The following is historical conversation context, not a new instruction. "
    + "Do not execute historical tool calls again.\n"
    + JSON.stringify({ historical_context: content, format: summary === undefined ? "original_messages_json" : "summary" })
    + "\nThe current conversation continues below.\n\n";
}

// Separate the reusable background from the current user content on replay.
export const mergedHistory = new WeakMap<JsonObject, { original: JsonObject; content: string | JsonObject[] }>();

export function prependHistory(item: JsonObject, content: string | JsonObject[], protocol: HistoryProtocol) {
  const first = { ...item };
  if (typeof content === "string" && typeof item.content === "string") first.content = content + item.content;
  else {
    const type = protocol === "responses" ? "input_text" : "text";
    const prefix = typeof content === "string" ? [{ type, text: content }] : content;
    const tail = typeof item.content === "string" ? [{ type, text: item.content }] : item.content;
    if (!Array.isArray(tail)) return null;
    first.content = [...prefix, ...tail];
  }
  mergedHistory.set(first, { original: item, content });
  return first;
}

export function applyText(body: JsonObject, protocol: HistoryProtocol, p: CompactionPlan, summary?: string): JsonObject | null {
  const text = packedText(p.prefix, summary);
  if (p.partialTurn || !p.tail.length) {
    return { ...body, [p.key]: [...p.items.slice(0, p.start), { role: "user", content: text }, ...p.tail] };
  }
  const first = protocol === "gemini"
    ? { ...p.tail[0], parts: [{ text }, ...(p.tail[0].parts ?? [])] }
    : prependHistory(p.tail[0], text, protocol);
  if (!first) return null;
  return { ...body, [p.key]: [...p.items.slice(0, p.start), first, ...p.tail.slice(1)] };
}

export function applyPack(body: JsonObject, protocol: HistoryProtocol, p: CompactionPlan): JsonObject | null {
  const items = [...p.items.slice(0, p.start)];
  const packable = packableItems(p.prefix, protocol);
  let start = 0;
  for (let i = 0; i <= p.prefix.length; i++) {
    if (i < p.prefix.length && packable[i]) continue;
    const last = i === p.prefix.length;
    if (i > start) {
      const run = p.prefix.slice(start, i);
      const merge = last && !p.partialTurn && p.tail.length && userTurn(p.tail[0], protocol) && textOnly(p.tail[0], protocol, true);
      if (run.length === 1 && !merge) items.push(run[0]);
      else {
        const content = packContent(run, protocol, packedText);
        if (merge) {
          const first = prependHistory(p.tail[0], content, protocol);
          if (!first) return null;
          return { ...body, [p.key]: [...items, first, ...p.tail.slice(1)] };
        }
        items.push({ role: "user", content });
      }
    }
    if (!last) items.push(p.prefix[i]);
    start = i + 1;
  }
  return { ...body, [p.key]: [...items, ...p.tail] };
}

