import { accountHeaders, providerBaseURLs, providerCredentials } from "./provider-config.js";

const TIMEOUT_MS = 8000;
const KEY_CONCURRENCY = 4;

function amount(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return;
  const number = Number(value);
  if (Number.isFinite(number) && number >= 0) return number;
}

// Legacy OpenAI-compatible billing APIs report usage in hundredths of the
// subscription limit's unit. Proxies may use currency or tokens despite the USD
// field name, so do not invent a unit. Query the whole history: many compatible
// gateways expose a lifetime quota and ignore the date parameters.
async function billingBalance(base, headers, options) {
  const subscriptionURL = new URL("dashboard/billing/subscription", base);
  const usageURL = new URL("dashboard/billing/usage", base);
  usageURL.searchParams.set("start_date", "1970-01-01");
  usageURL.searchParams.set("end_date", new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const read = async (url) => {
    const response = await fetch(url, { ...options, headers, redirect: "error" });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error("Billing request failed");
    }
    return response.json();
  };
  // Settle both requests before releasing this worker's slot, even if one fails
  // early. Otherwise a slow sibling could accumulate across keys and roots.
  const results = await Promise.allSettled([read(subscriptionURL), read(usageURL)]);
  if (results.some((result) => result.status === "rejected")) return;
  const [subscription, usage] = results.map((result) => result.value);
  if (!subscription || !usage || subscription.error || usage.error || subscription.success === false || usage.success === false) return;
  const limit = amount(subscription.hard_limit_usd), used = amount(usage.total_usage);
  if (limit === undefined || used === undefined) return;
  const balance = limit - used / 100;
  if (Number.isFinite(balance)) return balance;
}

// Deliberately independent from the inference fallback queue. Query every
// normalized key, without rotating inference credentials or backup base URLs.
export async function providerUsage(config) {
  const base = new URL(providerBaseURLs(config)[0]);
  const keys = providerCredentials(config, config.id);
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const options = { signal,
    ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
    ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
  };
  // Some gateways mount billing alongside /v1, others at the site root. Never
  // probe a different origin or follow redirects with provider credentials.
  const roots = [...new Set([base.href, new URL("/", base).href])];
  const balances = [];
  let next = 0;
  const worker = async () => {
    while (next < keys.length && !signal.aborted) {
      const key = keys[next++];
      try {
        const headers = accountHeaders(config.headers ?? {}, key, "chat");
        for (const root of roots) {
          if (signal.aborted) break;
          const balance = await billingBalance(root, headers, options);
          if (balance !== undefined && !signal.aborted) {
            balances.push(balance);
            break;
          }
        }
      } catch {
        // HTTP bodies and transport errors can contain credentials; expose neither.
      }
    }
  };
  // One shared deadline covers running keys, queued keys and root fallback.
  await Promise.all(Array.from({ length: Math.min(KEY_CONCURRENCY, keys.length) }, worker));
  const balance = balances.reduce((sum, value) => sum + value, 0);
  if (!balances.length || !Number.isFinite(balance)) return {
    error: "余额暂不可用：上游未提供兼容的 billing 接口或查询失败", windows: [],
  };
  const partial = balances.length < keys.length;
  return { windows: [{ name: partial ? "余额（部分）" : "余额", balance, aside: true }],
    ...(partial ? { error: `余额查询部分成功（${balances.length}/${keys.length}）` } : {}),
  };
}
