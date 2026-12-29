import { amount, bodyError, httpFailure, responseBody, UpstreamBalanceError, siteBase, type PresetContext } from "./sdk.ts";

export async function newapiBalance(ctx: PresetContext, headers = ctx.headers, cache?: RequestCache) {
  headers.delete("new-api-user");
  headers.set("authorization", ctx.key);
  if (ctx.userId !== undefined) headers.set("new-api-user", ctx.userId);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const response = await ctx.fetch(new URL("api/user/self", siteBase(ctx.baseURL)), { headers, cache });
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
