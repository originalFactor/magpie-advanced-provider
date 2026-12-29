import { connectSub2ApiSession, definePanelPreset, isObject as object, type CheckinResult, type PanelReply } from "../../src/lib/checkin/sdk.ts";

function amount(value: unknown) {
  if (!(typeof value === "number" || typeof value === "string" && value.trim())
    || !Number.isFinite(Number(value)) || Number(value) < 0) return undefined;
  return Number(value);
}
function panelURL(baseURL: string) {
  const url = new URL(baseURL);
  url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "")}/`;
  url.search = "";
  url.hash = "";
  return url;
}
function failure(response: PanelReply): CheckinResult {
  if (response.status === 401 || response.status === 403)
    return { outcome: "failed", message: "apikey.casa 登录已失效或无签到权限，请更新对应 API key 的 cred" };
  if (response.message && /已签到|already/i.test(response.message))
    return { outcome: "done", message: "今日已完成签到" };
  return { outcome: "failed", message: "apikey.casa 签到请求失败，请检查站点状态或稍后重试" };
}

// The web refresh token is isolated from inference credentials and persisted
// with the rotated session before any account request.
export default definePanelPreset(async (ctx, session) => {
  if (!session.refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 apikey.casa 网页 refresh token" };
  const api = connectSub2ApiSession(ctx, session, { panel: panelURL(ctx.baseURL), refreshUrl: "api/v1/auth/refresh", expires: true });
  if (!session.accessToken && !await api.refresh())
    return { outcome: "failed", message: "apikey.casa refresh token 换取 access token 失败，请检查 refresh token" };

  const status = await api.call("api/v1/redeem/checkin");
  if (!status.ok) return failure(status);
  const data = object(status.data) ? status.data : {};
  if (typeof data.checked_in !== "boolean")
    return { outcome: "failed", message: "apikey.casa 签到状态返回异常" };
  const reward = amount(data.reward);
  if (data.checked_in) return { outcome: "done", message: reward !== undefined && reward > 0
    ? `今日已完成签到（今日奖励 $${reward.toFixed(2)}）` : "今日已完成签到" };
  if (reward === undefined || reward <= 0)
    return { outcome: "inactive", message: "apikey.casa 当前未开启每日签到奖励" };

  const claim = await api.call("api/v1/redeem/checkin", "POST");
  if (!claim.ok) return failure(claim);
  const credit = amount(object(claim.data) ? claim.data.reward : undefined) ?? reward;
  return { outcome: "claimed", credit, message: `签到成功，获得 $${credit.toFixed(2)} 余额` };
});