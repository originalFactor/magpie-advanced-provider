import { createWafState } from "wafer-ts";
import { balanceFetch, balancePresets, errorMessage, UpstreamBalanceError } from "./balance-presets.ts";
import { loadScript } from "./custom-script.ts";
import { accountHeaders, balanceStyle, providerBaseURLs, providerBalanceCredentials, providerCredentials, type ProviderConfig } from "./provider-config.ts";
import { anyRouterHeaders } from "./anyrouter.ts";

export interface ProviderUsage {
  windows: { name: string; balance: number; aside: true }[];
  error?: string;
  results?: { id: string; balance?: number; error?: { message: string; responseContent?: string } }[];
}

const TIMEOUT_MS = 60000;
const KEY_CONCURRENCY = 4;

export interface BalanceContext {
  id: string;
  baseURL: string;
  key: string;
  userId?: string;
  headers: Headers;
  signal: AbortSignal;
  fetch(path: string | URL, init?: RequestInit): Promise<Response>;
}

type BalanceHandler = ReturnType<typeof loadScript<BalanceContext>>;
const scripts = new WeakMap<ProviderConfig, BalanceHandler>();

async function runCustom(config: ProviderConfig, context: BalanceContext) {
  let handler = scripts.get(config);
  if (!handler) {
    const script = config.balance;
    if (typeof script !== "object" || script.type === "preset") throw new Error("缺少余额查询脚本");
    handler = loadScript<BalanceContext>(script);
    scripts.set(config, handler);
    handler.catch(() => scripts.delete(config));
  }
  const { signal } = context;
  const deadline = Promise.withResolvers<never>();
  const abort = () => deadline.reject(new Error("余额查询超时"));
  signal.addEventListener("abort", abort, { once: true });
  try {
    const value = await Promise.race([handler.then(run => run(context)), deadline.promise]);
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error();
    return value;
  } catch {
    throw new Error(signal.aborted ? "余额查询超时" : "自定义余额查询失败，请检查代码和返回值");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Deliberately independent from the inference fallback queue. Query every
// normalized key, without rotating inference credentials or backup base URLs.
export async function providerUsage(config: ProviderConfig & { id: string }): Promise<ProviderUsage> {
  const style = balanceStyle(config);
  if (style === "none") return { windows: [] };
  const keys = providerBalanceCredentials(config, config.id);
  if (!keys.length) return { windows: [] };
  const base = new URL(providerBaseURLs(config)[0]);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const newapi = style === "newapi" || style === "anyrouter";
  const fixedHeaders = config.balanceUseWafer ? {} : config.headers ?? {};
  const options = { signal,
    ...(style === "anyrouter" ? { cache: "no-store" as const } : {}),
    ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
    ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
  };
  // NewAPI's site API sits beside v1; preserve reverse-proxy path prefixes.
  // Only OpenAI billing probes another root. Never follow auth redirects.
  if (newapi) base.pathname = base.pathname.replace(/\/v1\/$/, "/");
  const roots = style === "openai" ? [...new Set([base.href, new URL("/", base).href])] : [base.href];
  const results: NonNullable<ProviderUsage["results"]> = keys.map((_, index) => ({ id: `key-${index + 1}` }));
  const inferenceCredentials = providerCredentials(config, config.id);
  const secrets = [...new Set([...keys.flatMap(({ key, user_id }) => [key, user_id].filter((value): value is string => Boolean(value))),
    ...inferenceCredentials, ...Object.values(config.headers ?? {})])].filter(Boolean).sort((a, b) => b.length - a.length);
  const variants = [...new Set(secrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(variants.map(secret => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const redact = (value: string) => value.replace(pattern, "[redacted]");
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const index = next++;
      const { key, user_id } = keys[index];
      try {
        if (signal.aborted) throw signal.reason ?? new Error("余额查询超时：共享请求时限已到");
        const wafState = config.balanceUseWafer ? createWafState() : undefined;
        const headers = style === "anyrouter" && wafState ? await anyRouterHeaders(options, true)
          : newapi ? new Headers(fixedHeaders) : accountHeaders(fixedHeaders, key, "chat");
        if ("outcome" in headers) throw new UpstreamBalanceError(headers.message, headers.responseContent);
        if (style === "custom") {
          const context: BalanceContext = {
            id: config.id, baseURL: base.href, key, userId: user_id, headers, signal,
            fetch: (path, init = {}) => {
              const url = new URL(path, base);
              const defaults = url.origin === base.origin ? headers : undefined;
              const requestSignal = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
              return balanceFetch(url, { ...init, ...options, signal: requestSignal, redirect: "error" },
                new Headers(init.headers ?? defaults), wafState);
            },
          };
          const balance = await runCustom(config, context);
          results[index] = { id: results[index].id, balance };
          continue;
        }
        if (newapi) {
          headers.delete("x-api-key"); headers.delete("api-key"); headers.delete("new-api-user");
          headers.set("authorization", key);
          if (user_id !== undefined) headers.set("new-api-user", user_id);
          if (!headers.has("accept")) headers.set("accept", "application/json");
        }
        let rootError: unknown;
        for (const root of roots) {
          if (signal.aborted) break;
          try {
            const balance = await balancePresets[style](root, headers, options, wafState);
            if (balance !== undefined && !signal.aborted) { results[index] = { id: results[index].id, balance }; break; }
          } catch (error) { rootError = error; }
        }
        if (results[index].balance === undefined) throw rootError ?? new UpstreamBalanceError("查询未完成或上游没有提供有效额度数据");
      } catch (error) {
        const message = redact(errorMessage(error).replace(/https?:\/\/\S+/gi, "[redacted URL]")) || "余额查询失败";
        const responseContent = error instanceof UpstreamBalanceError && error.responseContent !== undefined
          ? redact(error.responseContent) : undefined;
        results[index] = { id: results[index].id, error: { message, ...(responseContent === undefined ? {} : { responseContent }) } };
      }
    }
  };
  // One shared deadline covers running keys, queued keys and root fallback.
  await Promise.all(Array.from({ length: Math.min(KEY_CONCURRENCY, keys.length) }, worker));
  const balances = results.flatMap(({ balance }) => balance === undefined ? [] : [balance]);
  const balance = balances.reduce((sum, value) => sum + value, 0);
  const failures = results.filter((result) => result.error);
  const partial = failures.length > 0;
  if (!Number.isFinite(balance)) {
    for (const result of results) if (result.balance !== undefined) {
      result.error = { message: "额度汇总超出有限数值范围" }; delete result.balance;
    }
    return { error: "余额暂不可用：额度汇总超出有限数值范围", windows: [], results };
  }
  const reason = newapi ? `${style === "anyrouter" ? "AnyRouter" : "NewAPI"} user/self 接口未返回有效额度或查询失败`
    : style === "sub2api" ? "Sub2API usage 接口未返回有限余额或查询失败" : "上游未提供兼容的 billing 接口或查询失败";
  const error = partial ? balances.length ? `余额查询部分成功（${balances.length}/${keys.length}）`
    : failures[0]?.error?.message ?? `余额暂不可用：${reason}` : undefined;
  return { windows: balances.length ? [{ name: partial ? "余额（部分）" : "余额", balance, aside: true }] : [],
    ...(error ? { error } : {}), results };
}
