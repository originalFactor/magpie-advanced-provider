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

function failure(response: PanelResponse): CheckinResult {
  if (response.status === 401 || response.status === 403)
    return { outcome: "failed", message: "apikey.casa 登录已失效或无签到权限，请更新对应 API key 的 cred" };
  if (response.message && /已签到|already/i.test(response.message))
    return { outcome: "done", message: "今日已完成签到" };
  return { outcome: "failed", message: "apikey.casa 签到请求失败，请检查站点状态或稍后重试" };
}

// The web refresh token is isolated from inference credentials and persisted
// with the rotated session by withCheckinSession before any account request.
export default definePanelPreset(async (ctx, session) => {
  const refreshToken = session.refreshToken;
  let accessToken = session.accessToken;
  let refreshAttempted = false;
  const panel = panelURL(ctx.baseURL);

  const request = async (path: string, method = "GET", body?: { refresh_token: string }, authenticate = true) => {
    ctx.signal.throwIfAborted();
    const headers = new Headers({ accept: "application/json" });
    if (authenticate && accessToken) headers.set("authorization", `Bearer ${accessToken}`);
    if (body !== undefined) headers.set("content-type", "application/json");
    const response = await ctx.fetch(new URL(path, panel), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    let parsed: JsonObject | undefined;
    try { parsed = await response.json(); } catch { /* Do not expose upstream response bodies. */ }
    const data = object(parsed?.data) ? parsed.data : object(parsed) && parsed.code === undefined ? parsed : undefined;
    const codeOk = object(parsed) && (parsed.code === undefined || parsed.code === 0 || parsed.code === "0" || parsed.code === "OK");
    return panelResponse(response.status, response.ok && codeOk, data, typeof parsed?.message === "string" ? parsed.message : "");
  };

  const refresh = async () => {
    refreshAttempted = true;
    const response = await request("api/v1/auth/refresh", "POST", { refresh_token: refreshToken }, false);
    const { ok, data } = response;
    if (!ok || !token(data.access_token)
      || data.refresh_token !== undefined && !token(data.refresh_token)) return false;
    const tokens = { accessToken: data.access_token.trim(), refreshToken: data.refresh_token?.trim() ?? refreshToken };
    await session.save!(tokens);
    accessToken = tokens.accessToken;
    return true;
  };

  const call = async (path: string, method = "GET") => {
    let response = await request(path, method);
    if (response.status === 401 && refreshToken && !refreshAttempted && await refresh())
      response = await request(path, method);
    return response;
  };

  if (!refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 apikey.casa 网页 refresh token" };
  if (!accessToken && !await refresh())
    return { outcome: "failed", message: "apikey.casa refresh token 换取 access token 失败，请检查 refresh token" };

  const status = await call("api/v1/redeem/checkin");
  if (!status.ok) return failure(status);
  if (typeof status.data.checked_in !== "boolean")
    return { outcome: "failed", message: "apikey.casa 签到状态返回异常" };
  const reward = amount(status.data.reward);
  if (status.data.checked_in) return { outcome: "done", message: reward !== undefined && reward > 0
    ? `今日已完成签到（今日奖励 $${reward.toFixed(2)}）` : "今日已完成签到" };
  if (reward === undefined || reward <= 0)
    return { outcome: "inactive", message: "apikey.casa 当前未开启每日签到奖励" };

  const claim = await call("api/v1/redeem/checkin", "POST");
  if (!claim.ok) return failure(claim);
  const credit = amount(claim.data.reward) ?? reward;
  return { outcome: "claimed", credit, message: `签到成功，获得 $${credit.toFixed(2)} 余额` };
});
