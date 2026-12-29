import { amount, bodyError, definePreset, httpFailure, responseBody, UpstreamBalanceError } from "../../src/lib/balance/sdk.ts";
import type { BalanceContext } from "../../src/lib/balance/types.ts";

// Legacy OpenAI-compatible billing APIs report usage in hundredths of the
// subscription limit's unit. Proxies may use currency or tokens despite the USD
// field name, so do not invent a unit. Query the whole history: many compatible
// gateways expose a lifetime quota and ignore the date parameters.
async function billingBalance(base: string, fetch: BalanceContext["fetch"]) {
  const subscriptionURL = new URL("dashboard/billing/subscription", base);
  const usageURL = new URL("dashboard/billing/usage", base);
  usageURL.searchParams.set("start_date", "1970-01-01");
  usageURL.searchParams.set("end_date", new Date(Date.now() + 86400000).toISOString().slice(0, 10));
  const read = async (url: URL) => {
    const response = await fetch(url);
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

export default definePreset({
  async run({ baseURL, fetch, signal }) {
    try { return await billingBalance(baseURL, fetch); }
    catch (error) {
      const root = new URL("/", baseURL).href;
      if (signal.aborted || root === baseURL) throw error;
      return billingBalance(root, fetch);
    }
  },
});
