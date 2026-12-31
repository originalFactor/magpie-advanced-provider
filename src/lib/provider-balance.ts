import { createWafState } from "wafer-ts";
import { balanceFetch, errorMessage, UpstreamBalanceError } from "./balance/sdk.ts";
import { loadScript } from "./custom-script.ts";
import { accountHeaders, balanceStyle, providerBaseURLs, providerBalanceCredentials, providerCredentials, type ProviderConfig } from "./provider-config.ts";
import { balancePresets } from "./balance/registry.ts";
import type { BalanceContext } from "./balance/types.ts";
import { createCodexFetch } from "./codex-fetch.ts";
import { proxySecrets } from "./provider-proxy.ts";

export interface ProviderUsage {
  windows: { name: string; balance: number; aside: true }[];
  error?: string;
  results?: { id: string; balance?: number; error?: { message: string; responseContent?: string } }[];
}

const TIMEOUT_MS = 60000;
const KEY_CONCURRENCY = 4;

type BalanceHandler = ReturnType<typeof loadScript<BalanceContext>>;
const scripts = new WeakMap<ProviderConfig, BalanceHandler>();

function runCustom(config: ProviderConfig, context: BalanceContext) {
  let handler = scripts.get(config);
  if (!handler) {
    const script = config.balance;
    if (typeof script !== "object" || script.type === "preset") throw new Error("缺少余额查询脚本");
    handler = loadScript<BalanceContext>(script);
    scripts.set(config, handler);
    handler.catch(() => scripts.delete(config));
  }
  return handler.then(run => run(context));
}

async function queryBalance(query: Promise<unknown>, signal: AbortSignal, custom: boolean) {
  const deadline = Promise.withResolvers<never>();
  const abort = () => deadline.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const value = await Promise.race([query, deadline.promise]);
    if (typeof value !== "number" || !Number.isFinite(value)) throw new UpstreamBalanceError("余额预设未返回有限数值");
    return value;
  } catch (error) {
    if (!custom) throw error;
    throw new Error(signal.aborted ? "余额查询超时" : "自定义余额查询失败，请检查代码和返回值");
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Deliberately independent from the inference fallback queue. Query every
// normalized key, without rotating inference credentials or backup base URLs.
export async function providerUsage(config: ProviderConfig & { id: string }, stop?: AbortSignal): Promise<ProviderUsage> {
  const client = createCodexFetch(config);
  try {
    return await queryUsage(config, client.fetch, stop);
  } finally {
    await client.close();
  }
}

async function queryUsage(config: ProviderConfig & { id: string }, send: ReturnType<typeof createCodexFetch>["fetch"], stop?: AbortSignal): Promise<ProviderUsage> {
  const style = balanceStyle(config);
  if (style === "none") return { windows: [] };
  const keys = providerBalanceCredentials(config, config.id);
  if (!keys.length) return { windows: [] };
  const base = new URL(providerBaseURLs(config)[0]);
  const preset = balancePresets.get(style);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
  const fixedHeaders = config.balanceUseWafer ? {} : config.headers ?? {};
  const options = { signal,
    ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
    ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
  };
  const results: NonNullable<ProviderUsage["results"]> = keys.map((_, index) => ({ id: `key-${index + 1}` }));
  const inferenceCredentials = providerCredentials(config, config.id);
  const secrets = [...new Set([...keys.flatMap(({ key, user_id }) => [key, user_id].filter((value): value is string => Boolean(value))),
    ...inferenceCredentials, ...Object.values(config.headers ?? {}), ...proxySecrets(config.proxy)])].filter(Boolean).sort((a, b) => b.length - a.length);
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
        const headers = accountHeaders(fixedHeaders, key, "chat");
        const context: BalanceContext = {
          id: config.id, baseURL: base.href, key, userId: user_id, headers, signal,
          fetch: (path, init = {}) => {
            const url = new URL(path, base);
            const defaults = url.origin === base.origin ? headers : undefined;
            const requestSignal = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
            return balanceFetch(url, { ...init, ...options, signal: requestSignal, redirect: "error" },
              new Headers(init.headers ?? defaults), wafState, send);
          },
        };
        const query = preset ? preset.load().then(handler => handler.run({ ...context, useWafer: !!wafState, options, fetchImpl: send }))
          : runCustom(config, context);
        const balance = await queryBalance(query, signal, !preset);
        results[index] = { id: results[index].id, balance };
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
  const error = partial ? balances.length ? `余额查询部分成功（${balances.length}/${keys.length}）`
    : failures[0]?.error?.message ?? "余额暂不可用" : undefined;
  return { windows: balances.length ? [{ name: partial ? "余额（部分）" : "余额", balance, aside: true }] : [],
    ...(error ? { error } : {}), results };
}
