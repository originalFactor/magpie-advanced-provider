import { accountHeaders, balanceStyle, hasCheckinCredential, providerBaseURLs, providerBalanceCredentials, providerCredential } from "./provider-config.js";
import { anyRouterAccount } from "./anyrouter.js";
const TIMEOUT_MS = 8000;
const KEY_CONCURRENCY = 4;
class NewapiUserIdError extends Error {
}
function amount(value, allowNegative = false) {
    if (typeof value !== "number" && (typeof value !== "string" || !value.trim()))
        return;
    const number = Number(value);
    if (Number.isFinite(number) && (allowNegative || number >= 0))
        return number;
}
async function newapiBalance(base, headers, options) {
    const response = await fetch(new URL("api/user/self", base), { ...options, headers, redirect: "error" });
    if (!response.ok && response.status !== 401) {
        void response.body?.cancel().catch(() => { });
        return;
    }
    const body = await response.json();
    if (response.status === 401 && [
        "无权进行此操作，未提供 New-Api-User",
        "无权进行此操作，New-Api-User 格式错误",
        "无权进行此操作，New-Api-User 与登录用户不匹配",
    ].includes(body?.message)) {
        throw new NewapiUserIdError("余额暂不可用：请在 API key 的 balance_key JSON 字符串中的 user_id 配置与系统访问令牌所属账号一致的数字用户 ID");
    }
    if (!response.ok || !body || body.error || body.success === false)
        return;
    const quota = amount(body.data?.quota, true);
    if (quota !== undefined)
        return quota / 500000;
}
async function sub2apiBalance(base, headers, options) {
    const response = await fetch(new URL("usage", base), { ...options, headers, redirect: "error" });
    if (!response.ok) {
        void response.body?.cancel().catch(() => { });
        return;
    }
    const body = await response.json();
    if (!body || body.error || body.success === false || body.isValid === false)
        return;
    const balance = amount(body.remaining, true);
    // Sub2API subscriptions use -1 for unlimited, not a monetary balance.
    if (body.subscription && balance !== undefined && balance < 0)
        return;
    return balance;
}
// Legacy OpenAI-compatible billing APIs report usage in hundredths of the
// subscription limit's unit. Proxies may use currency or tokens despite the USD
// field name, so do not invent a unit. Query the whole history: many compatible
// gateways expose a lifetime quota and ignore the date parameters.
async function billingBalance(base, headers, options, anyRouter = false) {
    const subscriptionURL = new URL("dashboard/billing/subscription", base);
    const usageURL = new URL("dashboard/billing/usage", base);
    usageURL.searchParams.set("start_date", "1970-01-01");
    usageURL.searchParams.set("end_date", new Date(Date.now() + 86400000).toISOString().slice(0, 10));
    const read = async (url) => {
        const response = await fetch(url, { ...options, headers, redirect: "error" });
        if (!response.ok) {
            void response.body?.cancel().catch(() => { });
            throw new Error("Billing request failed");
        }
        return response.json();
    };
    // Settle both requests before releasing this worker's slot, even if one fails
    // early. Otherwise a slow sibling could accumulate across keys and roots.
    const [subscriptionResult, usageResult] = await Promise.allSettled([read(subscriptionURL), read(usageURL)]);
    if (subscriptionResult.status === "rejected" || usageResult.status === "rejected")
        return;
    const subscription = subscriptionResult.value, usage = usageResult.value;
    if (!subscription || !usage || subscription.error || usage.error || subscription.success === false || usage.success === false)
        return;
    const limit = amount(subscription.hard_limit_usd), used = amount(usage.total_usage);
    if (limit === undefined || used === undefined)
        return;
    // New API reports a synthetic limit for unlimited keys.
    if (anyRouter && limit === 100000000)
        return;
    const balance = limit - used / 100;
    if (Number.isFinite(balance))
        return balance;
}
// Deliberately independent from the inference fallback queue. Query every
// normalized key, without rotating inference credentials or backup base URLs.
export async function providerUsage(config) {
    const style = balanceStyle(config);
    if (style === "none" || (style === "anyrouter" && !hasCheckinCredential(config)))
        return { windows: [] };
    const base = new URL(providerBaseURLs(config)[0]);
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    if (style === "anyrouter") {
        const result = await anyRouterAccount(config, "balance", signal);
        if ("balance" in result)
            return { windows: [{ name: "余额", balance: result.balance, aside: true }] };
        if (result.billingHeaders && !signal.aborted) {
            const headers = accountHeaders(result.billingHeaders, providerCredential(config, config.id), "chat");
            const remaining = await billingBalance(base.href, headers, { signal, ...(config.http1Only ? { protocol: "http1.1" } : {}) }, true);
            if (remaining !== undefined && !signal.aborted)
                return { windows: [{ name: "密钥额度", balance: remaining, aside: true }] };
        }
        return { error: result.message, windows: [] };
    }
    const keys = providerBalanceCredentials(config, config.id);
    if (!keys.length)
        return { windows: [] };
    const options = { signal,
        ...(config.http1Only === true ? { protocol: "http1.1" } : {}),
        ...(config.rejectUnauthorized === false ? { tls: { rejectUnauthorized: false } } : {}),
    };
    // NewAPI's site API sits beside v1; preserve reverse-proxy path prefixes.
    // Only OpenAI billing probes another root. Never follow auth redirects.
    if (style === "newapi")
        base.pathname = base.pathname.replace(/\/v1\/$/, "/");
    const roots = style === "openai" ? [...new Set([base.href, new URL("/", base).href])] : [base.href];
    const readBalance = style === "newapi" ? newapiBalance : style === "sub2api" ? sub2apiBalance : billingBalance;
    const balances = [];
    let next = 0, balanceError;
    const worker = async () => {
        while (next < keys.length && !signal.aborted) {
            const { key, user_id } = keys[next++];
            try {
                const headers = style === "newapi" ? new Headers(config.headers) : accountHeaders(config.headers ?? {}, key, "chat");
                if (style === "newapi") {
                    headers.delete("x-api-key");
                    headers.delete("api-key");
                    headers.delete("new-api-user");
                    headers.set("authorization", key);
                    if (user_id !== undefined)
                        headers.set("new-api-user", user_id);
                    if (!headers.has("accept"))
                        headers.set("accept", "application/json");
                }
                for (const root of roots) {
                    if (signal.aborted)
                        break;
                    const balance = await readBalance(root, headers, options);
                    if (balance !== undefined && !signal.aborted) {
                        balances.push(balance);
                        break;
                    }
                }
            }
            catch (error) {
                if (error instanceof NewapiUserIdError)
                    balanceError = error.message;
                // HTTP bodies and transport errors can contain credentials; expose neither.
            }
        }
    };
    // One shared deadline covers running keys, queued keys and root fallback.
    await Promise.all(Array.from({ length: Math.min(KEY_CONCURRENCY, keys.length) }, worker));
    const balance = balances.reduce((sum, value) => sum + value, 0);
    if (!balances.length || !Number.isFinite(balance))
        return {
            error: balanceError ?? (style === "newapi" ? "余额暂不可用：NewAPI user/self 接口未返回有效额度或查询失败" : style === "sub2api" ? "余额暂不可用：Sub2API usage 接口未返回有限余额或查询失败" : "余额暂不可用：上游未提供兼容的 billing 接口或查询失败"), windows: [],
        };
    const partial = balances.length < keys.length;
    return { windows: [{ name: partial ? "余额（部分）" : "余额", balance, aside: true }],
        ...(partial ? { error: `余额查询部分成功（${balances.length}/${keys.length}）` } : {}),
    };
}
