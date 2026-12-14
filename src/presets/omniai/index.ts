import { definePanelPreset, panelResponse, type PanelResponse, type CheckinResult, type JsonObject } from "../../lib/checkin/sdk.js";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const token = (value: unknown) => typeof value === "string" && value.trim();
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

function failure(response: PanelResponse): CheckinResult {
  if (response.status === 403 && response.message === "每日签到已暂停")
    return { outcome: "inactive", message: "OmniAI 每日签到已暂停", until: timestamp(response.data?.next_reset_at) };
  if (response.status === 403 && ["CAPTCHA_REQUIRED", "TURNSTILE_REQUIRED"].includes(response.reason))
    return { outcome: "captcha", message: "请在 OmniAI 网站完成验证后再签到" };
  return { outcome: "failed", message: "OmniAI 签到请求失败，请检查网站状态或稍后重试" };
}

// Refresh token is supplied by the current API key's cred binding. The paired rotated tokens
// are stored in the private check-in session before any request uses them.
export default definePanelPreset(async (ctx, session) => {
  const refreshToken = session.refreshToken;
  let accessToken = session.accessToken;
  let expiresAt = session.accessExpiresAt ?? NaN;
  let refreshAttempted = false;
  const panel = panelURL(ctx.baseURL);

  const request = async (path: string, method = "GET", body?: { refresh_token: string }, authenticate = true) => {
    ctx.signal.throwIfAborted();
    const headers = new Headers({ accept: "application/json", "accept-language": "zh", "x-user-ui-request": "1" });
    if (authenticate && accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await ctx.fetch(new URL(path, panel), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let parsed: JsonObject | undefined;
    try { parsed = await response.json(); } catch { /* Do not expose upstream bodies. */ }
    const data = object(parsed?.data) ? parsed.data : undefined;
    const reasonValue = parsed?.reason ?? parsed?.error?.reason;
    return panelResponse(response.status, response.ok && object(parsed) && parsed.code === 0, data,
      typeof parsed?.message === "string" ? parsed.message : "", typeof reasonValue === "string" ? reasonValue : "");
  };

  const refresh = async () => {
    refreshAttempted = true;
    const response = await request("api/v1/auth/refresh", "POST", { refresh_token: refreshToken }, false);
    const { ok, data } = response;
    const seconds = data?.expires_in;
    if (!ok || !token(data.access_token) || !token(data.refresh_token)
      || typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return false;
    const nextExpiry = Date.now() + seconds * 1000;
    if (!Number.isFinite(nextExpiry) || nextExpiry > 8640000000000000) return false;
    const tokens = { accessToken: data.access_token.trim(), refreshToken: data.refresh_token.trim(), accessExpiresAt: nextExpiry };
    await session.save!(tokens);
    accessToken = tokens.accessToken;
    expiresAt = tokens.accessExpiresAt;
    return true;
  };

  const call = async (path: string, method = "GET") => {
    let response = await request(path, method);
    if (response.status === 401 && refreshToken && !refreshAttempted && await refresh())
      response = await request(path, method);
    return response;
  };

  if (!refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 OmniAI 网页 refresh token" };
  if (!accessToken || !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 30000) {
    if (!await refresh()) return { outcome: "failed", message: "OmniAI refresh token 换取 access token 失败，请检查 refresh token" };
  }

  const status = await call("api/checkin/status");
  if (!status.ok) return failure(status);
  const state = status.data;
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
  const credit = count(claim.data.amount);
  if (credit === undefined) return { outcome: "failed", message: "OmniAI 签到响应缺少有效奖励金额" };
  const claimUntil = timestamp(claim.data.next_reset_at) ?? until;
  return { outcome: "claimed", credit, message: `签到成功，获得 $${credit} 站内调用额度`,
    ...(claimUntil ? { until: claimUntil } : {}),
    ...(Number.isInteger(claim.data.streak) && claim.data.streak >= 0 ? { streak: claim.data.streak } : {}) };
});
