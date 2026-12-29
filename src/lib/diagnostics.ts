import { randomUUID } from "node:crypto";
import type { JsonObject, Protocol } from "./types.ts";
import type { CompactionKind, CompactionMethod } from "./session-compaction.ts";

const methods: Record<CompactionKind | CompactionMethod, string> = {
  compaction_trigger: "原生触发", "/responses/compact": "原生 compact", compaction: "原生压缩",
  forced_compaction: "强制原生压缩", summary: "摘要", forced_summary: "强制摘要", pack: "打包", forced_pack: "强制打包",
};

type FailureDetail = ReturnType<typeof failureDetails>;
type DiagnosticEvent =
  | { event: "passthrough"; stream: boolean; count: number }
  | { event: "planning"; stream: boolean; chain?: string; incoming: number; effective: number; maxMessages?: number;
      matchedPrefix?: number; compressionRequired: boolean }
  | { event: "compaction_completed"; method: CompactionKind; count: number }
  | { event: "inference_completed"; status: number }
  | { event: "inference_completed"; status: string; output: JsonObject[] }
  | { event: "inference_rejected"; status: number }
  | ({ event: "compaction_attempt_failed"; method: CompactionMethod; durationMs: number } & FailureDetail)
  | ({ event: "compaction_failed" | "inference_stream_failed" | "request_failed" } & FailureDetail);

// Upstream messages and arbitrary error codes can contain credentials or prompts.
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "ERR_HTTP2_STREAM_ERROR", "ERR_HTTP2_SESSION_ERROR", "ConnectionClosed", "ConnectionReset"]);

interface Failure {
  name?: string;
  status?: number;
  code?: string;
  cause?: { name?: string; code?: string };
}

interface ErrorLike {
  name?: unknown;
  code?: unknown;
  message?: unknown;
  cause?: unknown;
}

export function failureDetails(caught: unknown, signal: AbortSignal) {
  const error = caught as Failure | null;
  if (signal.aborted) return { reason: signal.reason?.name === "TimeoutError" ? "request_timeout" : "cancelled" };
  if (error?.name === "TimeoutError") return { reason: "attempt_timeout" };
  if (error && Number.isInteger(error.status)) return { reason: "http_error", status: error.status };
  const code = error?.cause?.code ?? error?.code ?? (error?.cause?.name ?? error?.name);
  return { reason: code && NETWORK_CODES.has(code) ? code : "other" };
}

// Only allowlisted codes reach clients and logs: upstream messages and error
// codes can carry credentials or prompts.
export function failureCode(caught: unknown) {
  const error = caught as Failure | null;
  if (error?.name === "TimeoutError") return "TIMEOUT";
  if (error?.name === "AbortError") return "CANCELLED";
  const code = error?.cause?.code ?? error?.code ?? (error?.cause?.name ?? error?.name);
  return code && NETWORK_CODES.has(code) ? code : "UPSTREAM_CONNECTION_ERROR";
}

export function failureMessage(caught: unknown) {
  if (typeof caught === "string") return caught.trim().slice(0, 4096);
  if (!caught || typeof caught !== "object") return "";
  const seen = new Set<unknown>();
  let code = "", name = "", text = "", current: unknown = caught;
  for (let depth = 0; depth < 5 && current && typeof current === "object" && !seen.has(current); depth++) {
    seen.add(current);
    const error = current as ErrorLike;
    if (!code) {
      const candidate = typeof error.code === "string" && error.code.trim() ? error.code.trim()
        : typeof error.name === "string" && NETWORK_CODES.has(error.name.trim()) ? error.name.trim() : "";
      if (candidate) code = candidate;
    }
    if (!name && typeof error.name === "string" && error.name.trim() && error.name !== "Error") name = error.name.trim();
    const message = typeof error.message === "string" ? error.message.trim() : "";
    if (message.length > text.length) text = message;
    current = error.cause;
  }
  if (code && text && !text.includes(code)) return `${code}: ${text}`.slice(0, 4096);
  if (text) return text.slice(0, 4096);
  return (code || name).slice(0, 4096);
}

let writeDiagnostic = (line: string) => console.error(line);

export function setDiagnosticWriter(writer: (line: string) => void) {
  writeDiagnostic = writer;
}

const reasons: Record<string, string> = {
  request_timeout: "请求超时", cancelled: "请求已取消", attempt_timeout: "单次尝试超时", other: "未知错误",
};

function describeEvent(e: DiagnosticEvent): string {
  switch (e.event) {
    case "passthrough": return (e.stream ? "流式直通" : "非流式直通") + "，输入 " + e.count + " 条";
    case "planning": {
      const cache = e.matchedPrefix === undefined ? "未使用缓存" : e.matchedPrefix ? "缓存命中 " + e.matchedPrefix + " 条" : "缓存未命中";
      return [e.stream ? "流式请求" : "非流式请求", e.chain, "输入 " + e.incoming + " 条", cache,
        "有效上下文 " + e.effective + " 条" + (e.maxMessages ? "（上限 " + e.maxMessages + " 条）" : ""),
        e.compressionRequired ? "需要压缩" : "无需压缩"].filter(Boolean).join("，");
    }
    case "compaction_completed":
      return "压缩完成，方式为" + methods[e.method] + "，保留 " + e.count + " 条";
    case "inference_completed": {
      if (!("output" in e)) return "推理完成，HTTP " + e.status;
      const status = e.status === "completed" ? "推理完成" : e.status === "incomplete" ? "推理未完整结束"
        : e.status === "cancelled" ? "推理已取消" : "推理失败";
      const calls = e.output.filter(item => item?.type === "function_call" || item?.type === "custom_tool_call").length;
      return status + "，输出 " + e.output.length + " 项" + (calls ? "，工具调用 " + calls + " 次" : "");
    }
    case "inference_rejected": return (e.status < 300 ? "上游响应异常，HTTP " : "上游拒绝推理，HTTP ") + e.status;
    default: {
      const reason = e.status !== undefined ? "HTTP " + e.status : reasons[e.reason] ?? e.reason;
      if (e.event === "compaction_attempt_failed") return methods[e.method] + "尝试失败，" + reason + "，本次耗时 " + Math.round(e.durationMs) + " ms";
      const stage = e.event === "compaction_failed" ? "压缩失败" : e.event === "inference_stream_failed" ? "推理流中断" : "请求失败";
      return stage + "，" + reason;
    }
  }
}

export function createDiagnosticLog(provider: string, protocol: Protocol) {
  const started = performance.now(), requestId = randomUUID().slice(0, 8);
  const prefix = "[magpie-advanced-provider] [" + provider + "/" + protocol + "] [#" + requestId + "] ";
  return (event: DiagnosticEvent) => {
    const elapsed = Math.round(performance.now() - started);
    writeDiagnostic(new Date().toISOString() + " " + prefix + describeEvent(event) + " · 累计 " + elapsed + " ms");
  };
}
