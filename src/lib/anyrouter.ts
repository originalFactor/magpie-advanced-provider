import { createWafBrowserUserAgent, createWafState, wafCookieHeader, withWaf, type WafFetchHandler, type WafFetchInit } from "wafer-ts";
import type { TransportFetch } from "./session-request.ts";
import { providerWafOptions } from "./provider-waf.ts";

const ORIGIN = "https://anyrouter.top";
const HOME_URL = `${ORIGIN}/`;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
type AnyRouterOptions = RequestInit & { protocol?: string; tls?: { rejectUnauthorized?: boolean } };
type Failure = { outcome: "failed" | "captcha" | "inactive" | "ineligible"; message: string; responseContent?: string };
const fail = (message: string, outcome: Failure["outcome"] = "failed"): Failure => ({ outcome, message: `AnyRouter：${message}` });

async function readErrorBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (!part.value?.byteLength) continue;
      const remaining = MAX_ERROR_BODY_BYTES - size;
      if (part.value.byteLength > remaining) {
        if (remaining > 0) chunks.push(part.value.subarray(0, remaining));
        void reader.cancel().catch(() => {});
        break;
      }
      chunks.push(part.value);
      size += part.value.byteLength;
    }
  } catch { /* Keep the prefix captured before the failure. */ }
  return chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
}

export async function anyRouterHeaders(options: AnyRouterOptions, includeResponse = false, send: TransportFetch = fetch): Promise<Headers | Failure> {
  options.signal?.throwIfAborted();
  const state = createWafState();
  const userAgent = createWafBrowserUserAgent();
  const fetchImpl: WafFetchHandler = async (input, init?: WafFetchInit) => send(input, {
    ...init,
    ...(options.protocol === undefined ? {} : { protocol: options.protocol }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
  } as RequestInit);
  let home: Response;
  try {
    home = await withWaf(HOME_URL, {
      signal: options.signal ?? undefined, method: "GET", redirect: "error", cache: options.cache, headers: {
        "user-agent": userAgent,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      },
    }, providerWafOptions(Object.assign(fetchImpl, { resolveProxy: send.resolveProxy }), state));
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return fail("读取站点首页失败");
  }
  const cookie = wafCookieHeader(HOME_URL, state);
  if (!cookie && (home.ok || home.status === 403)) {
    const result = fail("站点要求额外验证", "captcha");
    if (!includeResponse) { await home.body?.cancel().catch(() => {}); return result; }
    return { ...result, responseContent: await readErrorBody(home) };
  }
  if (!home.ok && home.status !== 403) {
    const result = fail(`读取站点首页失败（HTTP ${home.status}）`);
    if (!includeResponse) { await home.body?.cancel().catch(() => {}); return result; }
    return { ...result, responseContent: await readErrorBody(home) };
  }
  if (!cookie) { await home.body?.cancel().catch(() => {}); return fail("站点要求额外验证", "captcha"); }
  await home.body?.cancel().catch(() => {});
  return new Headers({ accept: "application/json", "user-agent": userAgent, origin: ORIGIN, referer: HOME_URL, cookie });
}
