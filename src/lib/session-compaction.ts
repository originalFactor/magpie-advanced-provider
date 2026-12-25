import { plan, applyText, applyPack, within, history, textOnly, hasPendingTools, rotationCompactionFormat } from "./core.ts";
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

function compressedMessages(summary: string, format: CompactionFormat) {
  if (format === "line") return [{ role: "user", content: summary.trim().replace(/[\r\n]+\s*/g, " ") }];
  let dialogue: JsonObject;
  try { dialogue = JSON.parse(summary); }
  catch { throw failure("invalid_summary", "Expected a compressed dialogue in JSON"); }
  if (typeof dialogue?.user !== "string" || !dialogue.user.trim() || typeof dialogue.assistant !== "string" || !dialogue.assistant.trim()) {
    throw failure("invalid_summary", "Compressed dialogue requires user and assistant text");
  }
  return [{ role: "user", content: dialogue.user }, { role: "assistant", content: dialogue.assistant }];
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

export function postCompactionItem(config: Policy["postCompactionInput"], items: JsonObject[], protocol: Protocol) {
  if (!config || hasPendingTools(items, protocol)) return;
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

export async function compactHistory(body: JsonObject, protocol: Protocol, policy: Policy,
  { protectedItems = 0, nativePost, compactPost, summaryPost, fallbackBody, signal, onFailure, willRotate,
    summarySameProvider = policy.summary?.useCurrentModel || policy.summary?.provider === undefined }: CompactionCallbacks = {}): Promise<CompactedBody | null> {
  const key = protocol === "responses" ? "input" : "messages";
  const mode = policy.compactionMode;
  const rotationFormat = rotationCompactionFormat(policy);
  const rotationOnly = within(body[key], protocol, policy);
  if (mode === "off" || (rotationOnly && (!rotationFormat || !willRotate?.(0)))) return null;
  const limit = policy.maxMessages;
  const planningPolicy = rotationOnly ? { ...policy, maxMessages: body[key].length } : policy;
  const threshold = limit === undefined || policy.maxRetainedRatio === undefined ? undefined : Math.max(1, Math.floor(limit * policy.maxRetainedRatio));
  const currentUser = hasCurrentUserInput(body[key]);
  const candidate = currentUser ? undefined : postCompactionItem(policy.postCompactionInput, body[key], protocol);
  let postInput: JsonObject | undefined;
  let format: CompactionFormat | undefined;
  // At capacity appendUserInput merges or skips the text, so it consumes no slot.
  const exceedsThreshold = (length: number) => threshold !== undefined && length + (postInput && length < limit! ? 1 : 0) > threshold;
  const finish = (result: JsonObject, kind: CompactionKind, forced: boolean): CompactedBody => {
    const items = result[key];
    const output: CompactedBody = { ...result, [COMPACTION_KIND]: kind };
    if (forced && !currentUser) output[COMPACTED_CURRENT_INPUT] = true;
    if (postInput) {
      output[key] = appendUserInput(items, postInput, protocol, limit);
      if (output[key] !== items) output[REUSABLE_INPUT] = items;
    }
    return output;
  };
  type Strategy = "native" | "summary" | "text" | "pack";
  const selectPlan = (source: JsonObject, strategy: Strategy, reserve = 0, fullHistory = false) => {
    const native = strategy === "native";
    const select = (extra: number, output?: CompactionFormat) => plan(source, protocol, planningPolicy, native, reserve + extra, rotationOnly, protectedItems,
      !native, fullHistory || (native && output === "line"), native ? "text" : strategy, output);
    // Prefer a separate user message, even when the original history fills the window.
    return (postInput && select(1, format)) ?? select(0, format) ?? (!native && strategy !== "pack" && format === "line" ? select(0) : null);
  };
  const fullPlan = (source: JsonObject, strategy: Strategy, reserve = 0): CompactionPlan => {
    if (currentUser) {
      const safe = selectPlan(source, strategy, reserve, true);
      if (!safe) throw failure("no_safe_cut", "No safe prefix fits while keeping the current user instruction");
      return safe;
    }
    const h = history(source, protocol);
    if (!h || h.start === h.items.length) throw failure("no_history", "No history is available for full compaction");
    return { ...h, prefix: h.items.slice(h.start), tail: [] };
  };
  const pack = (): CompactedBody | null => {
    const p = selectPlan(body, "pack");
    if (!p && rotationOnly) return null;
    let result = p && applyPack(body, protocol, p);
    const forced = result ? exceedsThreshold(result[key].length) : threshold !== undefined;
    if (forced) result = applyPack(body, protocol, fullPlan(body, "pack"));
    if (!forced && !p) throw failure("no_safe_cut", "No safe prefix is available for packing without discarding native history or current input");
    if (!result || !within(result[key], protocol, policy)) throw failure("pack_over_limit", "Packed input still exceeds configured limits");
    return finish(result, forced ? "forced_pack" : "pack", forced);
  };
  const summarize = async (): Promise<CompactedBody | null> => {
    const source = summarySameProvider ? body : fallbackBody ?? body;
    const strategy = summarySameProvider ? "summary" : "text";
    let p: CompactionPlan | null = selectPlan(source, strategy);
    if (!p && rotationOnly) return null;
    const size = format === "dialogue" ? 2 : format || p?.partialTurn ? 1 : 0;
    const forced = p ? exceedsThreshold(p.start + p.tail.length + size) : threshold !== undefined;
    if (forced) {
      // Validate the entire forced prefix before sending it to a foreign provider.
      p = fullPlan(source, "summary");
      if (!summarySameProvider && !p.prefix.every((item) => textOnly(item, protocol, true))) throw failure("opaque_summary_input", "Encrypted or opaque history cannot be sent to another summary provider");
    }
    if (!p) throw failure("no_safe_cut", "No safe prefix is available for summary; opaque history and the current input cannot be discarded");
    const text = JSON.stringify(p.prefix);
    const maxInputChars = policy.summary?.maxInputChars ?? 200000, maxTokens = policy.summary?.maxTokens ?? 2048;
    if (maxInputChars !== 0 && text.length > maxInputChars) throw failure("summary_input_too_large", "Historical prefix exceeds summary.maxInputChars");
    if (!summaryPost) throw failure("summary_unavailable", "Summary transport is unavailable");
    const native = summarySameProvider && !p.prefix.every((item) => textOnly(item, protocol, true));
    const prompt = summaryPrompt(format, policy.summary?.prompt);
    const model = policy.summary?.useCurrentModel ? body.model : policy.summary?.model ?? body.model;
    const data = await summaryPost({
      model, stream: false, ...(maxTokens === 0 ? {} : { max_tokens: maxTokens }),
      ...(native ? { native: true, tools: source.tools } : {}),
      messages: [{ role: "system", content: prompt }, ...(native ? [...p.prefix, { role: "user", content: prompt }]
        : [{ role: "user", content: summaryContent(p.prefix) }])],
    });
    checkUpstreamError(data);
    const choice = data?.choices?.[0], summary = choice?.message?.content;
    if (choice?.finish_reason !== "stop" || typeof summary !== "string" || !summary.trim() || summary.length >= text.length) {
      throw failure("invalid_summary", "Summary is incomplete, empty, invalid, or no shorter than the historical prefix");
    }
    const messages = format && compressedMessages(summary, format);
    const mergeLine = format === "line" && p.start + p.tail.length === limit;
    const result = messages && !mergeLine
      ? { ...source, [key]: [...p.items.slice(0, p.start), ...messages, ...p.tail] }
      : applyText(source, protocol, p, messages?.[0].content ?? summary);
    if (result && native && protocol === "responses") result[key].splice(p.start, 0, ...restorations(p.prefix));
    if (!result || !within(result[key], protocol, policy)) throw failure("summary_over_limit", "Summarized input still exceeds configured limits");
    return finish(result, forced ? "forced_summary" : "summary", forced);
  };
  const attempts: CompactionAttempt[] = [];
  let forceNative = false;
  const nativePlan = () => {
    let reserve = 1, p: CompactionPlan | null = null;
    for (let i = 0; !forceNative && i < 8; i++) {
      p = selectPlan(body, "native", reserve);
      if (!p) {
        if (rotationOnly) return null;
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
    const maxInputChars = policy.responses?.maxInputChars ?? 2000000;
    if (maxInputChars !== 0 && JSON.stringify(p.prefix).length > maxInputChars) throw failure("native_input_too_large", "Historical prefix exceeds responses.maxInputChars");
    return p;
  };
  const methods: CompactionMethod[] = [];
  if (protocol === "responses" && (mode === "responses" || (!mode && policy.responses?.enabled !== false))) methods.push("compaction_trigger", "/responses/compact");
  if (mode === "model" || (!mode && policy.summary?.enabled !== false)) methods.push("summary");
  if (!mode && policy.enablePack !== false) methods.push("pack");
  for (let index = 0; index < methods.length; index++) {
    signal?.throwIfAborted();
    const method = methods[index], started = performance.now();
    try {
      const counted = method !== "pack" && (method !== "summary" || summarySameProvider);
      const events = policy.postCompactionEvents;
      const rotates = willRotate?.(counted ? 1 : 0);
      format = rotates && rotationFormat ? rotationFormat : policy.messageLimitFormat ?? (mode ? "line" : undefined);
      const triggered = !events || events.includes("compaction") || (events.includes("sessionRotation") && rotates);
      postInput = triggered ? candidate : undefined;
      if (method === "summary") return await summarize();
      if (method === "pack") return pack();
      const p = nativePlan();
      if (!p) return null;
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
