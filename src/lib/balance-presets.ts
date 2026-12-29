import { withWaf, type WafFetchHandler, type WafState } from "wafer-ts";
import { HTTPError } from "./session-request.ts";
import { readText } from "./session-http.ts";
import type { JsonObject } from "./types.ts";


const BALANCE_BODY_LIMIT = 1024 * 1024;
type UpstreamRequestInit = RequestInit & { protocol?: string; tls?: { rejectUnauthorized: boolean } };

export class UpstreamBalanceError extends Error {
  readonly responseContent?: string;
  constructor(message: string, responseContent?: string) {
    super(message);
    this.responseContent = responseContent;
  }
}

function bodyError(body: unknown) {
  const value = body && typeof body === "object" ? body as JsonObject : undefined;
  const error = value?.error;
  return typeof value?.message === "string" ? value.message
    : typeof error === "string" ? error
      : error && typeof error === "object" && typeof error.message === "string" ? error.message
        : typeof value?.detail === "string" ? value.detail : undefined;
}

async function responseBody(response: Pick<Response, "ok" | "status" | "statusText" | "body">) {
  let content: string;
  try { content = await readText(response.body, BALANCE_BODY_LIMIT); }
  catch (error) {
    if (error instanceof HTTPError) throw new UpstreamBalanceError("上游余额响应过大");
    throw error;
  }
  let body: unknown;
  try { body = JSON.parse(content); }
  catch (error) {
    const status = response.ok ? "" : `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""} · `;
    throw new UpstreamBalanceError(`${status}响应 JSON 解析失败：${errorMessage(error)}`, content);
  }
  return { body: body as JsonObject, content };
}

export function errorMessage(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as (Error & { code?: string }) | undefined;
  return [error.message || error.name, cause?.code, cause?.message].filter(Boolean).join(" · ");
}

function httpFailure(response: Pick<Response, "status" | "statusText">, body: unknown, content: string) {
  return new UpstreamBalanceError(bodyError(body)?.trim() || `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`, content);
}

function amount(value: unknown, allowNegative = false) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
  const number = Number(value);
  if (Number.isFinite(number) && (allowNegative || number >= 0)) return number;
}

export async function balanceFetch(url: URL, options: UpstreamRequestInit, headers: Headers, state?: WafState) {
  if (!state) return fetch(url, { ...options, headers });
  const fetchImpl: WafFetchHandler = (input, init) => fetch(input, { ...init,
    ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  } as RequestInit);
  return withWaf(url, {
    body: options.body,
    method: options.method ?? "GET",
    // The account batch owns the deadline across keys and root fallback.
    signal: options.signal,
    redirect: options.redirect,
    cache: options.cache,
    headers,
  }, { fetchImpl, state });
}

async function newapiBalance(base: string, headers: Headers, options: RequestInit, state?: WafState) {
  const response = await balanceFetch(new URL("api/user/self", base), { ...options, redirect: "error" }, headers, state);
  const { body, content } = await responseBody(response);
  if (!response.ok && response.status !== 401) throw httpFailure(response, body, content);
  const userId = headers.get("new-api-user");
  const mismatchedUser = response.ok && userId && body?.data?.id !== undefined && String(body.data.id) !== userId;
  const rejectedUser = response.status === 401 && [
    "无权进行此操作，未提供 New-Api-User",
    "无权进行此操作，New-Api-User 格式错误",
    "无权进行此操作，New-Api-User 与登录用户不匹配",
  ].includes(body?.message);
  if (mismatchedUser || rejectedUser) {
    const reason = rejectedUser ? body.message : "返回的用户 ID 与 New-Api-User 不匹配";
    throw new UpstreamBalanceError(`${reason}。请在 API key 的 balance_key JSON 字符串中的 user_id 配置与系统访问令牌所属账号一致的数字用户 ID`, content);
  }
  if (!response.ok) throw httpFailure(response, body, content);
  if (!body || body.error || body.success === false) throw new UpstreamBalanceError(bodyError(body)?.trim() || "NewAPI user/self 接口未返回有效额度数据", content);
  const quota = amount(body.data?.quota, true);
  if (quota !== undefined) return quota / 500000;
  throw new UpstreamBalanceError("NewAPI 返回无效额度数据：quota 缺失或不是有限数值", content);
}

async function sub2apiBalance(base: string, headers: Headers, options: RequestInit, state?: WafState) {
  const response = await balanceFetch(new URL("usage", base), { ...options, redirect: "error" }, headers, state);
  const { body, content } = await responseBody(response);
  if (!response.ok) throw httpFailure(response, body, content);
  if (!body || body.error || body.success === false || body.isValid === false) throw new UpstreamBalanceError(bodyError(body)?.trim() || "上游返回无效余额数据", content);
  const balance = amount(body.remaining, true);
  // Sub2API subscriptions use -1 for unlimited, not a monetary balance.
  if (body.subscription && balance !== undefined && balance < 0) throw new UpstreamBalanceError("Sub2API 订阅为无限额度", content);
  if (balance === undefined) throw new UpstreamBalanceError("上游返回无效额度数据：remaining 缺失或不是有限数值", content);
  return balance;
}

// Legacy OpenAI-compatible billing APIs report usage in hundredths of the
// subscription limit's unit. Proxies may use currency or tokens despite the USD
// field name, so do not invent a unit. Query the whole history: many compatible
// gateways expose a lifetime quota and ignore the date parameters.
async function billingBalance(base: string, headers: Headers, options: RequestInit, state?: WafState) {
  const subscriptionURL = new URL("dashboard/billing/subscription", base);
  const usageURL = new URL("dashboard/billing/usage", base);
  usageURL.searchParams.set("start_date", "1970-01-01");
  usageURL.searchParams.set("end_date", new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const read = async (url: URL) => {
    const response = await balanceFetch(url, { ...options, redirect: "error" }, headers, state);
    const { body, content } = await responseBody(response);
    if (!response.ok) throw httpFailure(response, body, content);
    return { body, content };
  };
  // Settle both requests before releasing this worker's slot, even if one fails
  // early. Otherwise a slow sibling could accumulate across keys and roots.
  const [subscriptionResult, usageResult] = await Promise.allSettled([read(subscriptionURL), read(usageURL)]);
  if (subscriptionResult.status === "rejected") throw subscriptionResult.reason;
  if (usageResult.status === "rejected") throw usageResult.reason;
  const { body: subscription, content: subscriptionContent } = subscriptionResult.value;
  const { body: usage, content: usageContent } = usageResult.value;
  const content = `Subscription:\n${subscriptionContent}\n\nUsage:\n${usageContent}`;
  if (!subscription || !usage || subscription.error || usage.error || subscription.success === false || usage.success === false) {
    throw new UpstreamBalanceError(bodyError(subscription)?.trim() || bodyError(usage)?.trim() || "上游返回无效 billing 数据", content);
  }
  const limit = amount(subscription.hard_limit_usd), used = amount(usage.total_usage);
  if (limit === undefined || used === undefined) throw new UpstreamBalanceError(bodyError(subscription)?.trim() || bodyError(usage)?.trim() || "上游返回无效 billing 数据：额度字段缺失或不是有限数值", content);
  const balance = limit - used / 100;
  if (Number.isFinite(balance)) return balance;
  throw new UpstreamBalanceError("billing 余额计算结果不是有限数值", content);
}

export const balancePresets = { openai: billingBalance, sub2api: sub2apiBalance, newapi: newapiBalance, anyrouter: newapiBalance };
