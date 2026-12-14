import { definePanelPreset, panelResponse, type PanelResponse, type CheckinResult, type JsonObject } from "../../lib/checkin/sdk.js";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const token = (value: unknown) => typeof value === "string" && value.trim();
const amount = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim())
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
  if (response.status === 409 || response.reason === "CHECKIN_ALREADY_CLAIMED" || /already.*(check.?in|claim)|已签到/i.test(response.message))
    return { outcome: "done", message: "本轮已签到" };
  if (/captcha|turnstile/i.test(`${response.reason} ${response.message}`))
    return { outcome: "captcha", message: "请在 ChatflowsAI 网站完成验证后再签到" };
  if (response.status === 403 && /暂停|disabled|inactive/i.test(response.message))
    return { outcome: "inactive", message: "ChatflowsAI 每日签到已暂停" };
  if (response.status === 401) return { outcome: "failed", message: "ChatflowsAI 网页会话已过期，请检查 refresh token" };
  return { outcome: "failed", message: "ChatflowsAI 签到请求失败，请检查网站状态或稍后重试" };
}

// The web refresh token is supplied by this API key's cred binding; rotated
// credentials are persisted privately before panel requests use them.
export default definePanelPreset(async (ctx, session) => {
  const refreshToken = session.refreshToken;
  let accessToken = session.accessToken;
  let expiresAt = session.accessExpiresAt ?? NaN;
  let refreshAttempted = false;
  const panel = panelURL(ctx.baseURL);

  const request = async (path: string, method = "GET", body?: { refresh_token: string }, authenticate = true) => {
    ctx.signal.throwIfAborted();
    const headers = new Headers({ accept: "application/json", "x-user-ui-request": "1" });
    if (authenticate && accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    if (body !== undefined || method === "POST") headers.set("content-type", "application/json");
    const response = await ctx.fetch(new URL(path, panel), { method, headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let parsed: JsonObject | undefined;
    try { parsed = await response.json(); } catch { /* Never expose upstream response bodies. */ }
    const data = object(parsed?.data) ? parsed.data : object(parsed) && parsed.code === undefined ? parsed : undefined;
    const codeOK = object(parsed) && (parsed.code === undefined || parsed.code === 0 || parsed.code === "0" || parsed.code === "OK");
    const reason = parsed?.reason ?? parsed?.error?.code ?? parsed?.error?.reason;
    return panelResponse(response.status, response.ok && codeOK, data,
      typeof parsed?.message === "string" ? parsed.message : "", typeof reason === "string" ? reason : "");
  };

  const refresh = async () => {
    refreshAttempted = true;
    const response = await request("api/v1/auth/refresh", "POST", { refresh_token: refreshToken }, false);
    const { ok, data } = response;
    if (!ok || !token(data.access_token) || !token(data.refresh_token)
      || typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0) return false;
    const nextExpiry = Date.now() + data.expires_in * 1000;
    if (!Number.isFinite(nextExpiry) || nextExpiry > 8640000000000000) return false;
    const tokens = { accessToken: data.access_token.trim(), refreshToken: data.refresh_token.trim(), accessExpiresAt: nextExpiry };
    await session.save!(tokens);
    accessToken = tokens.accessToken;
    expiresAt = tokens.accessExpiresAt;
    return true;
  };

  const call = async (path: string, method = "GET") => {
    let response = await request(path, method);
    if (response.status === 401 && refreshToken && !refreshAttempted && await refresh()) response = await request(path, method);
    return response;
  };

  if (!refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 ChatflowsAI 网页 refresh token" };
  if (!accessToken || !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 30000) {
    if (!await refresh()) return { outcome: "failed", message: "ChatflowsAI refresh token 换取 access token 失败，请检查 refresh token" };
  }

  const status = await call("api/checkin/status");
  if (!status.ok) return failure(status);
  const state = status.data;
  const until = timestamp(state.next_reset_at);
  if (state.enabled === false) return { outcome: "inactive", message: "ChatflowsAI 每日签到已暂停", ...(until ? { until } : {}) };
  if (typeof state.checked_in !== "boolean" || typeof state.can_checkin !== "boolean")
    return { outcome: "failed", message: "ChatflowsAI 签到状态返回异常" };
  if (state.checked_in) return { outcome: "done", message: "本轮已签到", ...(until ? { until } : {}),
    ...(Number.isInteger(state.streak) && state.streak >= 0 ? { streak: state.streak } : {}) };
  if (!state.can_checkin) return { outcome: "ineligible", message: "ChatflowsAI 本轮暂不能签到", ...(until ? { until } : {}) };

  const claim = await call("api/checkin", "POST");
  if (!claim.ok) return failure(claim);
  const credit = amount(claim.data.amount);
  if (credit === undefined) return { outcome: "failed", message: "ChatflowsAI 签到响应缺少有效奖励金额" };
  const confirmed = await call("api/checkin/status");
  const claimUntil = timestamp(confirmed.ok ? confirmed.data.next_reset_at : undefined) ?? until;
  const streak = confirmed.ok && Number.isInteger(confirmed.data.streak) && confirmed.data.streak >= 0
    ? confirmed.data.streak : undefined;
  return { outcome: "claimed", credit, message: confirmed.ok && confirmed.data.checked_in
    ? `签到成功，获得 ${credit} 额度` : `已领取 ${credit} 额度，状态待刷新`,
    ...(claimUntil ? { until: claimUntil } : {}), ...(streak === undefined ? {} : { streak }) };
});
