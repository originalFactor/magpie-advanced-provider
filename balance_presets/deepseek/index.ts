import { amount, bodyError, definePreset, httpFailure, responseBody, UpstreamBalanceError, siteBase } from "../../src/lib/balance/sdk.ts";

export default definePreset({
  async run({ fetch, baseURL }) {
    const response = await fetch(new URL("user/balance", siteBase(baseURL)));
    const { body, content } = await responseBody(response);
    if (!response.ok) throw httpFailure(response, body, content);
    if (body?.error || body?.success === false) throw new UpstreamBalanceError(bodyError(body)?.trim() || "DeepSeek 余额查询失败", content);
    const usd = Array.isArray(body?.balance_infos) && body.balance_infos.find(info => info?.currency === "USD");
    if (!usd) throw new UpstreamBalanceError("DeepSeek 未返回 USD 余额", content);
    const balance = amount(usd.total_balance, true);
    if (balance === undefined) throw new UpstreamBalanceError("DeepSeek 的 USD 余额字段 total_balance 缺失或不是有限数值", content);
    return balance;
  },
});
