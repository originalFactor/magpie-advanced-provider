import { withWaf, type WafFetchHandler, type WafState } from "wafer-ts";
import { HTTPError } from "../session-request.ts";
import { readText } from "../session-http.ts";
import type { JsonObject } from "../types.ts";
import type { BalancePreset, PresetContext } from "./types.ts";
import type { TransportFetch } from "../session-request.ts";
import { providerWafOptions } from "../provider-waf.ts";

export type { BalancePreset, PresetContext } from "./types.ts";

export function definePreset(preset: BalancePreset): BalancePreset {
  return preset;
}

const BALANCE_BODY_LIMIT = 1024 * 1024;
type UpstreamRequestInit = PresetContext["options"];

export class UpstreamBalanceError extends Error {
  readonly responseContent?: string;
  constructor(message: string, responseContent?: string) {
    super(message);
    this.responseContent = responseContent;
  }
}

export function bodyError(body: unknown) {
  const value = body && typeof body === "object" ? body as JsonObject : undefined;
  const error = value?.error;
  return typeof value?.message === "string" ? value.message
    : typeof error === "string" ? error
      : error && typeof error === "object" && typeof error.message === "string" ? error.message
        : typeof value?.detail === "string" ? value.detail : undefined;
}

export async function responseBody(response: Pick<Response, "ok" | "status" | "statusText" | "body">) {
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

export function httpFailure(response: Pick<Response, "status" | "statusText">, body: unknown, content: string) {
  return new UpstreamBalanceError(bodyError(body)?.trim() || `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`, content);
}

export function amount(value: unknown, allowNegative = false) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
  const number = Number(value);
  if (Number.isFinite(number) && (allowNegative || number >= 0)) return number;
}

export async function balanceFetch(url: URL, options: UpstreamRequestInit, headers: Headers, state?: WafState, send: TransportFetch = fetch) {
  if (!state) return send(url, { ...options, headers });
  const fetchImpl: WafFetchHandler = async (input, init) => send(input, { ...init,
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
  }, providerWafOptions(Object.assign(fetchImpl, { resolveProxy: send.resolveProxy }), state));
}

export function siteBase(baseURL: string) {
  return baseURL.replace(/\/v1\/$/, "/");
}
