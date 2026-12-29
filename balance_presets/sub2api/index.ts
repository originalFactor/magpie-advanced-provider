import { amount, bodyError, definePreset, httpFailure, responseBody, UpstreamBalanceError } from "../../src/lib/balance/sdk.ts";

export default definePreset({
  async run({ fetch }) {
    const response = await fetch("usage");
    const { body, content } = await responseBody(response);
    if (!response.ok) throw httpFailure(response, body, content);
    if (!body || body.error || body.success === false || body.isValid === false) throw new UpstreamBalanceError(bodyError(body)?.trim() || "上游返回无效余额数据", content);
    const balance = amount(body.remaining, true);
    // Sub2API subscriptions use -1 for unlimited, not a monetary balance.
    if (body.subscription && balance !== undefined && balance < 0) throw new UpstreamBalanceError("Sub2API 订阅为无限额度", content);
    if (balance === undefined) throw new UpstreamBalanceError("上游返回无效额度数据：remaining 缺失或不是有限数值", content);
    return balance;
  },
});
