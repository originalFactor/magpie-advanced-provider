import { connectSub2ApiSession, definePanelPreset, isObject as object, type CheckinResult, type JsonObject, type PanelReply } from "../../src/lib/checkin/sdk.ts";

const ORIGIN = "https://jarvisai.to";

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const num = (value: unknown) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) { const n = Number(value); return Number.isFinite(n) ? n : null; }
  return null;
};
const unwrap = (value: unknown) => object(value) && "data" in value ? value.data : value;

function tokenPayload(token: string): JsonObject | undefined {
  try {
    const part = token.split(".")[1];
    if (!part) return undefined;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return object(payload) ? payload : undefined;
  } catch { return undefined; }
}

function isExpired(token: string) {
  const exp = num(tokenPayload(token)?.exp);
  return exp === null || Date.now() >= exp * 1000 - 60_000;
}

const authFailure = /expired|过期|失效|401|unauthorized|invalid token|invalid refresh|请先登录|未登录|重新登录|refresh_token_invalid/i;

// Sub2API rotates the refresh token on every refresh, so the rotated pair is persisted
// before later requests use it. The credential is always the web refresh token.
export default definePanelPreset(async (ctx, session) => {
  const configured = new URL(ctx.baseURL);
  if (configured.protocol !== "https:" || configured.hostname !== "jarvisai.to")
    return { outcome: "failed", message: "Jarvis 预设仅支持 https://jarvisai.to 作为首个 Base URL" };
  if (!session.refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 Jarvis 网页 refresh token" };

  const api = connectSub2ApiSession(ctx, session, {
    panel: new URL(ORIGIN + "/"),
    refreshUrl: "/api/v1/auth/refresh",
    // Persist the JWT expiry so a saved, unexpired token skips another refresh.
    expires: true,
    valid: tokens => tokens.accessToken !== "" && typeof tokens.accessExpiresAt === "number"
      && !isExpired(tokens.accessToken),
  });
  const call = (path: string, method = "GET", body?: JsonObject) => api.call(path, method, body, { retry: false });

  if (!await api.ensure())
    return { outcome: "failed", message: "Jarvis 面板令牌刷新失败：refresh_token 已失效，请重新登录 jarvisai.to 后更新对应 API key 的 cred" };

  let refreshAttempted = false;
  const retryOnce = async (path: string, method = "GET", response: PanelReply) => {
    if (response.status !== 401 || refreshAttempted) return response;
    refreshAttempted = true;
    return (await api.refresh()) ? call(path, method) : response;
  };
  const attempt = async (path: string, method = "GET") => {
    const response = await call(path, method);
    return retryOnce(path, method, response);
  };

  const checkinStatus = async () => {
    let perks = await attempt("/perks/api/status");
    if (perks.ok) {
      const data = unwrap(perks.data);
      return { kind: "perks" as const, data: object(data) ? data : undefined };
    }
    if (perks.status !== 404)
      return { kind: "error" as const, error: perks.message || `HTTP ${perks.status}`, status: perks.status };
    let ext = await attempt("/api/checkin/status");
    if (ext.status === 404) return { unsupported: true as const };
    if (!ext.ok) return { kind: "error" as const, error: ext.message || `HTTP ${ext.status}`, status: ext.status };
    const data = unwrap(ext.data);
    return { kind: "ext" as const, data: object(data) ? data : undefined };
  };

  const status = await checkinStatus();
  if ("unsupported" in status) return { outcome: "inactive", message: "该站没有开启每日签到" };
  if ("error" in status && status.error) {
    if (status.status === 401 || authFailure.test(status.error))
      return { outcome: "failed", message: "Jarvis 登录已过期或令牌无效，请重新登录 jarvisai.to 后更新对应 API key 的 cred" };
    return { outcome: "failed", message: `读取 Jarvis 签到状态失败：${status.error}` };
  }
  const perks = status.kind === "perks";
  const data = status.data ?? {};
  const checkin = perks && object(data.checkin) ? data.checkin : data;
  if (perks && object(data.user) && data.user.banned === true) return { outcome: "ineligible", message: "账号已停用，无法签到" };
  const done = perks ? checkin.done === true : data.checked === true || data.checked_in === true;
  if (done) {
    const streak = num(checkin.streak) ?? num(data.streak);
    return { outcome: "done", message: streak !== null ? `今天已签到（连签 ${streak} 天）` : "今天已签到" };
  }
  if (!perks && data.enabled === false) return { outcome: "inactive", message: text(data.notice) || "该站签到未开启" };

  const claim = await call(perks ? "/perks/api/checkin" : "/api/checkin", "POST");
  if (claim.status === 404) return { outcome: "inactive", message: "该站没有开启每日签到" };
  if (!claim.ok) {
    const error = claim.message || `HTTP ${claim.status}`;
    if (/已签|already/i.test(error)) return { outcome: "done", message: "今天已签到" };
    if (claim.status === 401 || authFailure.test(error))
      return { outcome: "failed", message: "Jarvis 登录已过期，请重新登录 jarvisai.to 后更新对应 API key 的 cred" };
    return { outcome: "failed", message: `Jarvis 签到失败：${error}` };
  }
  const body = unwrap(claim.data);
  const amount = num(object(body) ? body.amount : undefined);
  const streak = num(object(body) ? body.streak : undefined);
  return {
    outcome: "claimed",
    ...(amount !== null && amount >= 0 ? { credit: amount } : {}),
    message: `签到成功${amount !== null && amount >= 0 ? `，+$${amount.toFixed(2)}` : ""}${streak !== null && streak > 0 ? `（连签 ${streak} 天）` : ""}`,
  } satisfies CheckinResult;
});