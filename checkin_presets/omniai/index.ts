import { connectSub2ApiSession, definePanelPreset, type CheckinResult, type PanelReply } from "../../src/lib/checkin/sdk.ts";

const count = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim())
  && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : undefined;

function panelURL(baseURL: string) {
  const url = new URL(baseURL);
  url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "")}/`;
  url.search = "";
  url.hash = "";
  return url;
}

function timestamp(value: unknown) {
  const result = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(result) && result > 0 && result <= 8640000000000000 ? new Date(result).toISOString() : undefined;
}

function failure(response: PanelReply): CheckinResult {
  if (response.status === 403 && response.message === "每日签到已暂停")
    return { outcome: "inactive", message: "OmniAI 每日签到已暂停", until: timestamp(response.data?.next_reset_at) };
  if (response.status === 403 && ["CAPTCHA_REQUIRED", "TURNSTILE_REQUIRED"].includes(response.reason))
    return { outcome: "captcha", message: "请在 OmniAI 网站完成验证后再签到" };
  return { outcome: "failed", message: "OmniAI 签到请求失败，请检查网站状态或稍后重试" };
}

// Refresh token is supplied by the current API key's cred binding. The paired rotated tokens
// are stored in the private check-in session before any request uses them.
export default definePanelPreset(async (ctx, session) => {
  if (!session.refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 OmniAI 网页 refresh token" };
  const api = connectSub2ApiSession(ctx, session, {
    panel: panelURL(ctx.baseURL),
    refreshUrl: "api/v1/auth/refresh",
    headers: { "accept-language": "zh" },
    userUI: true,
    expires: true,
    valid: tokens => tokens.accessToken !== "" && typeof tokens.accessExpiresAt === "number"
      && tokens.accessExpiresAt > Date.now() + 30_000,
  });
  if (!await api.ensure())
    return { outcome: "failed", message: "OmniAI refresh token 换取 access token 失败，请检查 refresh token" };
  const call = (path: string, method = "GET") => api.call(path, method, undefined, { headers: { "accept-language": "zh" } });

  const status = await call("api/checkin/status");
  if (!status.ok) return failure(status);
  const state = status.data!;
  const until = timestamp(state.next_reset_at);
  if (state.enabled === false) return { outcome: "inactive", message: "OmniAI 每日签到已暂停", ...(until ? { until } : {}) };
  if (state.enabled !== true || typeof state.checked_in !== "boolean")
    return { outcome: "failed", message: "OmniAI 签到状态返回异常" };
  if (state.checked_in) return { outcome: "done", message: "今日已签到", ...(until ? { until } : {}),
    ...(Number.isInteger(state.streak) && state.streak >= 0 ? { streak: state.streak } : {}) };
  if (state.can_checkin !== true) return { outcome: "failed", message: "OmniAI 当前未允许签到" };

  // A POST is retried only after a definite 401, never after ambiguous transport errors.
  const claim = await call("api/checkin", "POST");
  if (claim.status === 409) return { outcome: "done", message: "今日已签到", ...(until ? { until } : {}) };
  if (!claim.ok) return failure(claim);
  const credit = count(claim.data!.amount);
  if (credit === undefined) return { outcome: "failed", message: "OmniAI 签到响应缺少有效奖励金额" };
  const claimUntil = timestamp(claim.data!.next_reset_at) ?? until;
  return { outcome: "claimed", credit, message: `签到成功，获得 $${credit} 站内调用额度`,
    ...(claimUntil ? { until: claimUntil } : {}),
    ...(Number.isInteger(claim.data!.streak) && claim.data!.streak >= 0 ? { streak: claim.data!.streak } : {}) };
});
