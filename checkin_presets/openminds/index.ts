import { connectSub2ApiSession, definePanelPreset, type CheckinResult, type PanelReply } from "../../src/lib/checkin/sdk.ts";

const num = (value: unknown) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) { const n = Number(value); return Number.isFinite(n) ? n : null; }
  return null;
};
const truthyFlag = (value: unknown) => value === true || value === 1;
const DAILY_MIN_AVAILABLE = 0.01;
const SESSION_HINT = "官网会话无效或已过期，请重新登录 openminds.one 后更新对应 API key 的 cred";

function failure(response: PanelReply, stage: string): CheckinResult {
  if (response.status === 401 || response.status === 403)
    return { outcome: "failed", message: `${stage}失败：${SESSION_HINT}` };
  return { outcome: "failed", message: `${stage}失败，请稍后重试` };
}

// Refresh token is supplied by the current API key's cred binding. The paired rotated tokens
// are stored in the private check-in session before any request uses them. The console origin
// is fixed to openminds.one so website tickets never reach a different host.
export default definePanelPreset(async (ctx, session) => {
  const configured = new URL(ctx.baseURL);
  if (configured.protocol !== "https:" || !["openminds.one", "www.openminds.one"].includes(configured.hostname))
    return { outcome: "failed", message: "OpenMinds 预设仅支持 https://openminds.one 作为首个 Base URL" };
  if (!session.refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 OpenMinds 官网 refresh token" };
  const api = connectSub2ApiSession(ctx, session, {
    panel: new URL("https://openminds.one/"),
    refreshUrl: "api/v1/auth/refresh",
    expires: true,
    valid: tokens => tokens.accessToken !== "" && typeof tokens.accessExpiresAt === "number"
      && tokens.accessExpiresAt > Date.now() + 30_000,
  });
  if (!await api.ensure())
    return { outcome: "failed", message: "OpenMinds 官网 refresh token 换取 access token 失败，请检查 refresh token" };
  const request = (path: string, method = "GET", body?: Record<string, never>) => api.call(path, method, body);

  const initial = await request("claim/api/status");
  const state = initial.ok ? initial.data : undefined;
  if (!state) {
    if (initial.ok) return { outcome: "failed", message: "OpenMinds 每日补满状态返回异常" };
    return failure(initial, "读取每日补满状态");
  }
  if (state.enabled === false) return { outcome: "inactive", message: "OpenMinds 每日补满已关闭" };
  if (state.enabled !== undefined && !truthyFlag(state.enabled))
    return { outcome: "failed", message: "OpenMinds 每日补满状态返回异常" };
  if (truthyFlag(state.claimed_today)) {
    const credit = num(state.claimed_amount);
    return { outcome: "done", message: "今日已完成补满", ...(credit !== null && credit >= 0 ? { credit } : {}) };
  }
  const available = num(state.available);
  if (available === null) return { outcome: "failed", message: "OpenMinds 可补金额返回异常" };
  if (available < DAILY_MIN_AVAILABLE) return { outcome: "done", message: "今日暂无可补额度" };

  // A timed-out or non-200 POST is ambiguous: the site may have committed it. Never resend;
  // re-read status read-only (a 401 after POST is not proof of non-execution either).
  let claim: PanelReply;
  try {
    claim = await request("claim/api/daily", "POST", {});
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return { outcome: "failed", message: "OpenMinds 每日补满结果不明，请查看官网状态后再决定是否重试" };
  }
  if (claim.ok) {
    const credit = num(claim.data!.amount);
    return { outcome: "claimed", message: "OpenMinds 每日补满成功", ...(credit !== null && credit >= 0 ? { credit } : {}) };
  }
  try {
    const after = await request("claim/api/status");
    if (after.ok && truthyFlag(after.data!.claimed_today)) {
      const credit = num(after.data!.claimed_amount);
      return { outcome: "claimed", message: "OpenMinds 每日补满成功", ...(credit !== null && credit >= 0 ? { credit } : {}) };
    }
  } catch (error) {
    if (ctx.signal.aborted) throw error;
  }
  return { outcome: "failed", message: "OpenMinds 每日补满未确认成功，请查看官网状态后再决定是否重试" };
});
