import { plan, applyText, applyPack, within, history, textOnly, hasPendingTools, rotationCompactionFormat,
  isInstruction, packedText, responseSummaryRanges, userTurn } from "./core.ts";
import { DEFAULT_POST_COMPACTION_INPUT, summaryPrompt } from "./compaction-prompts.ts";
import { restorations } from "./native.ts";
import { summaryContent } from "./summary-input.ts";
import type { CompactionFormat, CompactionPlan, Policy } from "./core.ts";
import type { JsonObject, Protocol } from "./types.ts";

export { SUMMARY } from "./compaction-prompts.ts";

export const COMPACTED_CURRENT_INPUT = Symbol("current input included in history");
export const COMPACTION_KIND = Symbol("compaction kind");
export const REUSABLE_INPUT = Symbol("history before appending user input");

export type CompactionMethod = "compaction_trigger" | "/responses/compact" | "summary" | "pack";
export type CompactionKind = "compaction" | "forced_compaction" | "summary" | "forced_summary" | "pack" | "forced_pack";
export interface CompactedBody extends JsonObject {
  [COMPACTION_KIND]: CompactionKind;
  [COMPACTED_CURRENT_INPUT]?: true;
  [REUSABLE_INPUT]?: JsonObject[];
}

export interface CompactionAttempt {
  method: CompactionMethod;
  code: string;
  status?: number;
  message: string;
}

export interface SummaryPayload extends JsonObject {
  model: string;
  stream: false;
  messages: JsonObject[];
  max_tokens?: number;
  native?: true;
  tools?: JsonObject[];
}

export interface CompactionCallbacks {
  protectedItems?: number;
  willRotate?: (additionalCalls: number) => boolean;
  nativePost?: (payload: JsonObject) => Promise<JsonObject>;
  compactPost?: (payload: JsonObject) => Promise<JsonObject>;
  summaryPost?: (payload: SummaryPayload) => Promise<JsonObject>;
  fallbackBody?: JsonObject;
  signal?: AbortSignal;
  onFailure?: (method: CompactionMethod, durationMs: number, error: unknown) => void;
  summarySameProvider?: boolean;
}

export class CompactionError extends Error {
  declare code: "compaction_failed";
  declare attempts: CompactionAttempt[];

  constructor(attempts: CompactionAttempt[]) {
    super("All configured compaction methods failed");
    this.name = "CompactionError";
    this.code = "compaction_failed";
    this.attempts = attempts;
  }
}

function failure(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function compressedMessages(summary: string, format: CompactionFormat, protocol: Protocol, task?: JsonObject) {
  if (format !== "dialogue") {
    const context = format === "line" ? summary.trim().replace(/[\r\n]+\s*/g, " ") : summary.trim();
    if (!task) return [{ role: "user", content: context }];
    const type = protocol === "responses" ? "input_text" : "text";
    const parts = Array.isArray(task.content) ? task.content : [{ type, text: task.content }];
    const prefix = "Use this quoted history as background. ";
    const suffix = " Resume the following user request. ";
    const background = { type, text: prefix + JSON.stringify(context) + suffix };
    // Repeated compaction replaces the background block while keeping the request and its media.
    const first = parts[0]?.text;
    const replace = parts.length > 1 && parts[0].type === type && typeof first === "string"
      && first.startsWith(prefix) && first.endsWith(suffix);
    return [{ ...task, content: [background, ...parts.slice(replace ? 1 : 0)] }];
  }
  let dialogue: JsonObject;
  try { dialogue = JSON.parse(summary); }
  catch { throw failure("invalid_summary", "Expected a compressed dialogue in JSON"); }
  if (typeof dialogue?.user !== "string" || !dialogue.user.trim() || typeof dialogue.assistant !== "string" || !dialogue.assistant.trim()) {
    throw failure("invalid_summary", "Compressed dialogue requires user and assistant text");
  }
  // When the tool turn itself was summarized, only the original request speaks for the user.
  const content = task
    ? "Historical summary of user requests (quoted). " + JSON.stringify(dialogue.user) + "\n" + dialogue.assistant
    : dialogue.assistant;
  return [task ?? { role: "user", content: dialogue.user }, { role: "assistant", content }];
}

function checkUpstreamError(data: JsonObject) {
  if (data?.error) throw failure(data.error.code ?? data.error.type ?? "upstream_compaction_error",
    data.error.message ?? (typeof data.error === "string" ? data.error : "Upstream reported a compaction error"));
}

export function hasCurrentUserInput(items: JsonObject[]) {
  const last = items.findLast((item) => item.role !== "system" && item.role !== "developer"
    && item.type !== "configuration_update" && item.type !== "additional_tools");
  // Anthropic can attach a new instruction to the same message as tool results.
  return last?.role === "user" && (!Array.isArray(last.content) || last.content.some((part: JsonObject) =>
    part?.type !== "tool_result" && (part?.type !== "text" || typeof part.text !== "string" || part.text.trim())));
}

export function postCompactionItem(config: Policy["postCompactionInput"]) {
  if (!config) return;
  return { role: "user", content: config === true ? DEFAULT_POST_COMPACTION_INPUT : config };
}

// Keep the event out of the reusable prefix, even when the last user message
// must carry both the original input and the extra text in a full window.
export function appendUserInput(items: JsonObject[], extra: JsonObject, protocol: Protocol, limit?: number) {
  if (limit === undefined || items.length < limit) return [...items, extra];
  const last = items.at(-1);
  if (last?.role !== "user" || (typeof last.content !== "string" && !Array.isArray(last.content))) return items;
  const content = Array.isArray(last.content)
    ? [...last.content, { type: protocol === "responses" ? "input_text" : "text", text: extra.content }]
    : last.content + "\n\n" + extra.content;
  return [...items.slice(0, -1), { ...last, content }];
}

function isCommandSessionStatus(part: string | JsonObject) {
  const text = typeof part === "string" ? part : part?.type === "input_text" && part.text;
  if (typeof text !== "string") return false;
  const status = /^<command_sessions>([^<>]+)<\/command_sessions>$/.exec(text.trim())?.[1];
  return status === "none" || (status !== undefined && status.split(" | ").every(value =>
    /^(?:(?:running|exited; poll to collect)(?: \d+(?: \(in use\))?)+|\d+ omitted)$/.test(value)));
}

// Codex sends the current command list on each update, sometimes alongside other instructions.
function keepLatestCommandSessions(body: JsonObject, protectedItems: number) {
  const input: JsonObject[] = body.input;
  const hasStatus = (item: JsonObject) => isInstruction(item) && item.role === "developer"
    && (Array.isArray(item.content) ? item.content.some(isCommandSessionStatus) : isCommandSessionStatus(item.content));
  const end = Math.min(input.findLastIndex(hasStatus), input.length - protectedItems);
  if (end <= 0) return body;
  const items = input.flatMap((item, index) => {
    if (index >= end || !hasStatus(item)) return item;
    const content = Array.isArray(item.content) ? item.content.filter(part => !isCommandSessionStatus(part)) : [];
    return content.length ? [{ ...item, content }] : [];
  });
  return { ...body, input: items };
}

export async function compactHistory(body: JsonObject, protocol: Protocol, policy: Policy,
  { protectedItems = 0, nativePost, compactPost, summaryPost, fallbackBody, signal, onFailure, willRotate,
    summarySameProvider = policy.summary?.useCurrentModel || policy.summary?.provider === undefined }: CompactionCallbacks = {}): Promise<CompactedBody | null> {
  const key = protocol === "responses" ? "input" : "messages";
  const rotationFormat = rotationCompactionFormat(policy);
  const limit = policy.compactionMode === "off" ? undefined : policy.maxMessages;
  const overLimit = limit !== undefined && body[key].length > limit;
  const agentRotation = policy.handoff?.enabled && policy.handoff.mode === "agent" && willRotate?.(0) === true;
  const rotationDue = agentRotation || (rotationFormat !== undefined && willRotate?.(0) === true);
  if (!overLimit && !rotationDue) return null;
  if (protocol === "responses" && overLimit) {
    body = keepLatestCommandSessions(body, protectedItems);
    if (fallbackBody) fallbackBody = keepLatestCommandSessions(fallbackBody, protectedItems);
  }
  const rotationOnly = !overLimit || within(body[key], protocol, policy);
  const mode = agentRotation ? "pack" : policy.compactionMode;
  const planningPolicy = rotationOnly ? { ...policy, maxMessages: body[key].length } : policy;
  const window = planningPolicy.maxMessages!;
  const threshold = policy.maxRetainedRatio;
  const keepTail = hasCurrentUserInput(body[key]) || hasPendingTools(body[key], protocol);
  const candidate = keepTail ? undefined : postCompactionItem(policy.postCompactionInput);
  let postInput: JsonObject | undefined;
  let format: CompactionFormat | undefined;
  const outputFormat = (rotates?: boolean) => rotates && rotationFormat ? rotationFormat
    : policy.messageLimitFormat ?? (mode === "model" ? "line" : undefined);
  const configureOutput = (calls: number, method: CompactionMethod = "summary") => {
    const rotates = rotationDue || willRotate?.(calls);
    format = outputFormat(method === "summary" && rotates);
    const events = policy.postCompactionEvents;
    const triggered = !events || events.includes("compaction") || (events.includes("sessionRotation") && rotates);
    postInput = triggered ? candidate : undefined;
  };
  const exceedsThreshold = (length: number) => {
    // At capacity appendUserInput merges or skips the text, so it consumes no slot.
    const retained = postInput && (limit === undefined || length < limit) ? length + 1 : length;
    return threshold !== undefined && retained > 1 && retained / window > threshold;
  };
  const finish = (result: JsonObject, kind: CompactionKind, forced: boolean): CompactedBody => {
    const items = result[key];
    const output: CompactedBody = { ...result, [COMPACTION_KIND]: kind };
    if (forced && !keepTail) output[COMPACTED_CURRENT_INPUT] = true;
    if (postInput) {
      output[key] = appendUserInput(items, postInput, protocol, limit);
      if (output[key] !== items) output[REUSABLE_INPUT] = items;
    }
    return output;
  };
  let reduced: CompactedBody | null = null;
  if (overLimit && rotationOnly) {
    configureOutput(0);
    reduced = finish(body, "compaction", false);
    if (!rotationDue) return reduced;
  }
  type Strategy = "native" | "summary" | "text" | "pack";
  const selectPlan = (source: JsonObject, strategy: Strategy, reserve = 0, fullHistory = false, minTail = protectedItems) => {
    const native = strategy === "native";
    const select = (extra: number, output?: CompactionFormat) => plan(source, protocol, planningPolicy, native, reserve + extra, rotationOnly, minTail,
      !native, fullHistory || (native && output === "line"), native ? "text" : strategy, output);
    // Prefer a separate user message, even when the original history fills the window.
    return (postInput && select(1, format)) ?? select(0, format)
      ?? (!rotationOnly && !native && strategy !== "pack" && format && format !== "dialogue" ? select(0) : null);
  };
  const fullPlan = (source: JsonObject, strategy: Strategy, reserve = 0): CompactionPlan => {
    if (keepTail) {
      const safe = selectPlan(source, strategy, reserve, true);
      if (!safe) throw failure("no_safe_cut", "No safe prefix fits while keeping the current input and pending tool calls");
      return safe;
    }
    const h = history(source, protocol);
    if (!h || h.start === h.items.length) throw failure("no_history", "No history is available for full compaction");
    return { ...h, prefix: h.items.slice(h.start), tail: [] };
  };
  const pack = (): CompactedBody | null => {
    const p = selectPlan(body, "pack");
    let result = p && applyPack(body, protocol, p);
    const forced = result ? exceedsThreshold(result[key].length) : threshold !== undefined;
    if (forced) result = applyPack(body, protocol, fullPlan(body, "pack"));
    if (!forced && !p) throw failure("no_safe_cut", "No safe prefix is available for packing without discarding native history or current input");
    if (!result || !within(result[key], protocol, policy)) throw failure("pack_over_limit", "Packed input still exceeds configured limits");
    return finish(result, forced ? "forced_pack" : "pack", forced);
  };
  const source = summarySameProvider ? body : fallbackBody ?? body;
  const items: JsonObject[] = source[key];
  const lastUser = keepTail ? -1 : items.findLastIndex(item => userTurn(item, protocol));
  const maxInputChars = policy.summary?.maxInputChars ?? 200000;
  // Rebuild an oversized prefix from left to right. Each intermediate result
  // becomes the history for the next pass. Only the final pass adds notices/input.
  async function compactPrefix<T>(prefix: JsonObject[], strategy: "native" | "summary", limit: number,
    run: (part: JsonObject[]) => Promise<T>, replacement: (result: T) => JsonObject[]): Promise<T> {
    let carry: JsonObject[] = [];
    let offset = 0, batchLimit = Infinity;
    while (offset < prefix.length) {
      signal?.throwIfAborted();
      const part = [...carry];
      let chars = limit ? JSON.stringify(carry).length : 0;
      let next = offset;
      while (next < prefix.length && part.length < batchLimit) {
        const item = prefix[next];
        if (limit) {
          chars += JSON.stringify(item).length + (part.length ? 1 : 0);
          if (chars > limit) break;
        }
        part.push(item);
        next++;
      }
      if (next < prefix.length) {
        // One item of lookahead lets the normal planner recognize the next turn.
        const partial = plan({ [key]: [...part, prefix[next]] }, protocol,
          { maxMessages: part.length + 1, postCompactionInput: policy.postCompactionInput },
          strategy === "native", 0, true, 1, true, true, summarySameProvider ? "summary" : "text");
        if (!partial || partial.start || partial.prefix.length <= carry.length || partial.prefix.length < 2) {
          throw failure(strategy + "_input_too_large", "No complete history batch fits the compression input limit");
        }
        part.length = partial.prefix.length;
      }
      let result: T;
      try {
        result = await run(part);
      } catch (cause) {
        const error = cause as { code?: string; status?: number; message?: string };
        if (part.length <= 2 || (error.status !== 413 && error.code !== "context_length_exceeded"
          && !/maximum context length|context window exceeded|too many input tokens|reached \d+ model turns/i.test(error.message ?? ""))) throw cause;
        batchLimit = Math.max(2, Math.ceil(part.length / 2));
        continue;
      }
      offset += part.length - carry.length;
      if (offset === prefix.length) return result;
      carry = replacement(result);
      if (carry.length >= part.length) throw failure("no_safe_cut", "Intermediate compaction did not shorten history");
    }
    throw failure("no_history", "No history is available for compaction");
  }
  const requestSummary = async (prefix: JsonObject[]) => {
    signal?.throwIfAborted();
    const length = JSON.stringify(prefix).length;
    const maxTokens = policy.summary?.maxTokens ?? 2048;
    if (!summaryPost) throw failure("summary_unavailable", "Summary transport is unavailable");
    const native = !prefix.every((item) => textOnly(item, protocol, true));
    if (native && !summarySameProvider) throw failure("opaque_summary_input", "Encrypted or opaque history cannot be sent to another summary provider");
    const prompt = summaryPrompt(format, policy.summary?.prompt);
    const model = policy.summary?.useCurrentModel ? body.model : policy.summary?.model ?? body.model;
    const messages: JsonObject[] = [{ role: "system", content: prompt },
      ...(native ? prefix : [{ role: "user", content: summaryContent(prefix) }])];
    // Anthropic treats a trailing assistant message as a response prefill.
    if (native && protocol === "anthropic" && messages.at(-1)?.role === "assistant") {
      messages.push({ role: "user", content: "<end_of_history/>" });
    }
    const data = await summaryPost({
      model, stream: false, ...(maxTokens === 0 ? {} : { max_tokens: maxTokens }),
      ...(native ? { native: true, tools: source.tools } : {}),
      messages,
    });
    checkUpstreamError(data);
    const choice = data?.choices?.[0], summary = choice?.message?.content;
    if (choice?.message?.tool_calls?.length || choice?.message?.function_call || ["tool_calls", "function_call"].includes(choice?.finish_reason))
      throw failure("summary_tool_call", "Summary returned a tool call");
    if (choice?.finish_reason !== "stop") throw failure("invalid_summary", "Summary did not finish normally");
    if (typeof summary !== "string" || !summary.trim()) throw failure("invalid_summary", "Summary returned no text");
    if (summary.length >= length) throw failure("invalid_summary", `Summary length (${summary.length}) must be shorter than the historical prefix (${length})`);
    const task = lastUser >= 0 && prefix.includes(items[lastUser]) ? items[lastUser] : undefined;
    const messagesForHistory = format && compressedMessages(summary, format, protocol, task);
    return { summary, native, messagesForHistory };
  };
  const summarizePart = (prefix: JsonObject[]) => compactPrefix(prefix, "summary", maxInputChars, requestSummary,
    ({ summary, messagesForHistory }) => messagesForHistory ?? [{ role: "user", content: packedText([], summary) }]);
  const summarizeSegments = async (span: CompactionPlan) => {
    const ranges = responseSummaryRanges(span.prefix, maxInputChars, summarySameProvider);
    // Minimize model calls, then replace the selected ranges in conversation order.
    ranges.sort((a, b) => (b.end - b.start) - (a.end - a.start));
    const target = Math.floor(window * (policy.compactionTargetRatio ?? 0.5));
    let removed = 0, retained = span.items.length, count = 0;
    for (const [index, range] of ranges.entries()) {
      const calls = index + 1;
      // Crossing the SID limit changes the output width of every selected range.
      const output = summarySameProvider ? outputFormat(rotationDue || willRotate?.(calls)) : format;
      const width = output === "dialogue" ? 2 : 1;
      const size = range.end - range.start;
      if (size <= width) break;
      removed += size;
      const length = span.items.length - removed + calls * width;
      if (length < retained) {
        retained = length;
        count = calls;
      }
      if (retained <= target && !exceedsThreshold(retained)) break;
    }
    if (!count || retained > window) return null;
    if (summarySameProvider) configureOutput(count);
    const selected = ranges.slice(0, count).sort((a, b) => a.start - b.start);
    const items = span.items.slice(0, span.start);
    let offset = 0;
    for (const { start, end } of selected) {
      const part = span.prefix.slice(start, end);
      const { summary, messagesForHistory } = await summarizePart(part);
      const messages = messagesForHistory ?? [{ role: "user", content: packedText(part, summary) }];
      items.push(...span.prefix.slice(offset, start), ...messages);
      offset = end;
    }
    items.push(...span.prefix.slice(offset), ...span.tail);
    return finish({ ...source, [key]: items }, exceedsThreshold(retained) ? "forced_summary" : "summary", false);
  };
  const trySummary = async (activeTurn = 0): Promise<CompactedBody | null> => {
    const strategy = summarySameProvider ? "summary" : "text";
    const minTail = Math.max(protectedItems, activeTurn);
    let p: CompactionPlan | null = selectPlan(source, strategy, 0, false, minTail);
    const size = format === "dialogue" ? 2 : format || p?.partialTurn ? 1 : 0;
    const forced = p ? exceedsThreshold(p.start + p.tail.length + size) : threshold !== undefined;
    if (protocol === "responses" && (!p || p.tail.some(isInstruction))) {
      if (!p || forced || (maxInputChars && JSON.stringify(p.prefix).length > maxInputChars)) {
        // Native planning finds tool boundaries across instructions without sending a request.
        const span = forced && !keepTail && !minTail ? fullPlan(source, "summary") : selectPlan(source, "native", 0, true, minTail);
        if (span?.prefix.some(isInstruction)) return summarizeSegments(span);
      }
    }
    if (!p && rotationOnly) return null;
    if (forced) p = activeTurn ? selectPlan(source, strategy, 0, true, minTail) : fullPlan(source, "summary");
    if (!p || p.prefix.some(isInstruction)) return null;
    const { summary, native, messagesForHistory: messages } = await summarizePart(p.prefix);
    const mergeSummary = format !== "dialogue" && p.start + p.tail.length === window;
    const result = messages && !mergeSummary
      ? { ...source, [key]: [...p.items.slice(0, p.start), ...messages, ...p.tail] }
      : applyText(source, protocol, p, messages?.[0].content ?? summary);
    if (result && native && protocol === "responses") result[key].splice(p.start, 0, ...restorations(p.prefix));
    if (!result || (limit !== undefined && result[key].length > limit)) throw failure("summary_over_limit", "Summarized input still exceeds configured limits");
    return finish(result, forced ? "forced_summary" : "summary", forced && !activeTurn);
  };
  const summarize = async () => {
    // Prefer the entire active turn after tool results. Relax only if planning cannot fit it.
    const tail = items.length - lastUser;
    if (lastUser > 0 && tail < window) {
      const result = await trySummary(tail);
      if (result) return result;
    }
    const result = await trySummary();
    if (!result && !rotationOnly) throw failure("no_safe_cut", "No safe prefix is available for summary while preserving instructions and the current input");
    return result;
  };
  const attempts: CompactionAttempt[] = [];
  let forceNative = false;
  const nativePlan = () => {
    let reserve = 1, p: CompactionPlan | null = null;
    for (let i = 0; !forceNative && i < 8; i++) {
      p = selectPlan(body, "native", reserve);
      if (!p) {
        if (threshold !== undefined) { forceNative = true; break; }
        throw failure("no_safe_cut", "No safe historical prefix fits the configured limits without changing the current input");
      }
      const next = 1 + restorations(p.prefix).length;
      if (next === reserve) break;
      reserve = next;
    }
    if (!p || exceedsThreshold(p.start + reserve + p.tail.length)) {
      p = { ...fullPlan(body, "native", reserve), forced: true };
    }
    return p;
  };
  const nativeReplacement = async (method: CompactionMethod, p: CompactionPlan) => {
    let data;
    if (method === "compaction_trigger") {
      if (!nativePost) throw failure("trigger_unavailable", "Native trigger transport is unavailable");
      const payload: JsonObject = { model: body.model, stream: true, store: false };
      for (const key of ["instructions", "reasoning", "text", "tools", "prompt_cache_key"]) if (body[key] !== undefined) payload[key] = body[key];
      payload.input = [...p.items.slice(0, p.start), ...p.prefix, { type: "compaction_trigger" }];
      data = await nativePost(payload);
    } else {
      if (!compactPost) throw failure("compact_unavailable", "Standalone compact transport is unavailable");
      // The endpoint returns a replacement window, including preserved
      // messages. Keep pinned instructions outside that window.
      const payload: JsonObject = { model: body.model, input: p.prefix };
      if (body.instructions !== undefined) payload.instructions = body.instructions;
      if (body.prompt_cache_key !== undefined) payload.prompt_cache_key = body.prompt_cache_key;
      data = await compactPost(payload);
    }
    checkUpstreamError(data);
    const output = data?.output;
    const comp = Array.isArray(output) ? output.filter((x) => x?.type === "compaction") : [];
    const completed = method === "compaction_trigger" ? data?.status === "completed"
      : data?.object === "response.compaction" && (data.status === undefined || data.status === "completed");
    if (!completed || !comp.length || !comp.every((x) => typeof x.encrypted_content === "string" && x.encrypted_content)) {
      throw failure("invalid_compaction", "Upstream did not return completed, nonempty encrypted compaction");
    }
    const replacement: JsonObject[] = method === "compaction_trigger" ? comp : [...output];
    if (replacement.some((x) => !x || typeof x !== "object" || Array.isArray(x))) throw failure("invalid_compaction", "Compacted output contains invalid items");
    return replacement;
  };
  const methods: CompactionMethod[] = [];
  const nativeEnabled = protocol === "responses" && (mode === "responses" || (!mode && policy.responses?.enabled !== false));
  const summaryEnabled = mode === "model" || (!mode && policy.summary?.enabled !== false);
  const handoffPackFallback = policy.handoff?.enabled === true;
  // Prefer the handoff summary even when compression itself would trigger rotation.
  if (!agentRotation && (rotationDue || (rotationFormat && summarySameProvider && (nativeEnabled || summaryEnabled) && willRotate?.(1)))) {
    methods.push("summary");
  }
  if (!rotationOnly) {
    if (nativeEnabled) methods.push("compaction_trigger", "/responses/compact");
    if (summaryEnabled && !methods.includes("summary")) methods.push("summary");
    if (mode === "pack" || (!mode && policy.enablePack !== false) || handoffPackFallback) methods.push("pack");
  } else if (handoffPackFallback) methods.push("pack");
  for (let index = 0; index < methods.length; index++) {
    signal?.throwIfAborted();
    const method = methods[index], started = performance.now();
    try {
      const counted = method !== "pack" && (method !== "summary" || summarySameProvider);
      configureOutput(counted ? 1 : 0, method);
      if (method === "summary") {
        const result = await summarize();
        if (result || !rotationOnly || !handoffPackFallback) return result ?? reduced;
        continue;
      }
      if (method === "pack") return pack();
      const p = nativePlan();
      const replacement = await compactPrefix(p.prefix, "native", policy.responses?.maxInputChars ?? 2000000,
        (prefix) => nativeReplacement(method, { ...p, prefix }), (result) => result);
      const input = [...p.items.slice(0, p.start), ...replacement, ...restorations(p.prefix), ...p.tail];
      if (!p.forced && exceedsThreshold(input.length)) {
        forceNative = true;
        methods.splice(index + 1, 0, method);
        throw failure("retained_over_limit", "Native output exceeded the retention threshold");
      }
      if (!within(input, "responses", policy)) throw failure("compaction_over_limit", "Compacted input still exceeds configured limits");
      return finish({ ...body, input }, p.forced ? "forced_compaction" : "compaction", !!p.forced);
    } catch (cause) {
      onFailure?.(method, Math.round(performance.now() - started), cause);
      signal?.throwIfAborted();
      if (rotationOnly && !(handoffPackFallback && method === "summary")) return reduced;
      const error = cause as { name?: string; code?: string; cause?: { code?: string }; status?: number; message?: string };
      attempts.push({ method, code: error?.name === "TimeoutError" ? "TimeoutError" : error?.code ?? error?.cause?.code ?? error?.name ?? "compaction_error",
        ...(Number.isInteger(error?.status) ? { status: error.status } : {}), message: String(error?.message ?? error) });
    }
  }
  throw new CompactionError(attempts);
}

export function compactSession(body: JsonObject, policy: Policy, callbacks?: CompactionCallbacks) {
  return compactHistory(body, "responses", policy, callbacks);
}
