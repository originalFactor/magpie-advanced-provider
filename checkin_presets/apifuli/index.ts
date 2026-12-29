import { connectSub2ApiSession, definePanelPreset, isObject as object, type CheckinResult } from "../../src/lib/checkin/sdk.ts";

const panel = new URL("https://apifuli.com/api/v1/");
const boot = { "x-user-ui-request": "1", origin: panel.origin, referer: panel.origin + "/" };

function amount(value: unknown) {
  if (!(typeof value === "number" || typeof value === "string" && value.trim())
    || !Number.isFinite(Number(value)) || Number(value) < 0) return undefined;
  return Number(value);
}

function state(data: unknown) {
  const value = object(data) ? data : {};
  return {
    enabled: value.enabled !== false,
    claimed: value.checked_in === true,
    reward: value.reward === undefined ? undefined : amount(value.reward),
    streak: Number.isSafeInteger(value.streak_day) && Number(value.streak_day) >= 0 ? Number(value.streak_day)
      : Number.isSafeInteger(value.consecutive_days) && Number(value.consecutive_days) >= 0 ? Number(value.consecutive_days) : undefined,
    until: typeof value.next_claim_at === "string" && Number.isFinite(Date.parse(value.next_claim_at)) ? value.next_claim_at : undefined,
    raw: value,
  };
}

function failure(response: { status: number; reason?: string }, stage: string): CheckinResult {
  if (response.status === 401 || response.status === 403)
    return { outcome: "failed", message: "AI福利站网页会话无效或已过期，请更新对应 API key 的 cred 中的 refresh token" };
  if (/captcha|turnstile/i.test(response.reason ?? ""))
    return { outcome: "captcha", message: "AI福利站要求完成验证，请在网站完成验证后重试" };
  return { outcome: "failed", message: "AI福利站" + stage + "失败，请检查站点状态后重试" };
}

// The API key's cred holds the web refresh token. Its rotated pair is persisted privately
// before any panel request uses it.
export default definePanelPreset(async (ctx, session) => {
  if (!session.refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 AI福利站网页 refresh token" };
  const api = connectSub2ApiSession(ctx, session, {
    panel, refreshUrl: "auth/refresh", headers: boot,
    valid: tokens => tokens.accessToken !== "",
  });
  if (!await api.ensure())
    return { outcome: "failed", message: "AI福利站网页会话刷新失败，请更新对应 API key 的 cred 中的 refresh token" };
  const call = (path: string, method = "GET") => api.call(path, method);

  const initial = await call("redeem/checkin");
  if (!initial.ok) return failure(initial, "读取签到状态");
  const before = state(initial.data);
  if (before.enabled === false) return { outcome: "inactive", until: before.until, message: "AI福利站当前已暂停签到" };
  if (typeof before.raw.checked_in !== "boolean") return { outcome: "failed", message: "AI福利站签到状态格式异常，未提交签到" };
  if (before.claimed) return { outcome: "done", ...(before.streak === undefined ? {} : { streak: before.streak }), until: before.until, message: "今天已签到" };

  let claim;
  try { claim = await call("redeem/checkin", "POST"); }
  catch (error) {
    if (ctx.signal.aborted) throw error;
  }

  // A failed or interrupted POST can have committed. Read status only; never replay it here.
  let confirmed;
  try { confirmed = await call("redeem/checkin"); }
  catch (error) {
    if (ctx.signal.aborted) throw error;
  }
  if (!confirmed?.ok) return claim && !claim.ok ? failure(claim, "签到") : failure(confirmed ?? { status: 0 }, "确认签到结果");
  const after = state(confirmed.data);
  if (after.claimed) {
    const credit = amount(claim?.ok && object(claim.data) ? claim.data.reward : undefined) ?? after.reward;
    return { outcome: "claimed", ...(credit === undefined ? {} : { credit }), ...(after.streak === undefined ? {} : { streak: after.streak }),
      until: after.until, message: "签到成功" + (credit === undefined ? "" : "，获得 " + credit + " 额度") };
  }
  if (claim && !claim.ok) return failure(claim, "签到");
  return { outcome: "failed", until: before.until, message: "签到结果未确认；未重复提交，请到 AI福利站核对" };
});