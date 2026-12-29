import { connectSub2ApiSession, definePanelPreset, type CheckinResult, type PanelReply } from "../../src/lib/checkin/sdk.ts";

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

function failure(response: PanelReply): CheckinResult {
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
  const bot = { username: "@chatuserfl_bot", botId: "9024075701" };
  if (!ctx.telegram) return { outcome: "ineligible", message: "请为当前账号或密钥池选择已登录的 Telegram 账号（telegramAccount）" };
  const sent = await ctx.telegram.sendMessage(bot, "/checkin");
  const reply = await ctx.telegram.waitForReply(bot, sent.id);
  const success = /签到成功[！!]\s*\+([\d.]+)\s*额度，当前余额：([\d.]+)/.exec(reply.text);
  if (!success) {
    if (/已(?:经)?签(?:过)?到|今天.*签到|already checked in/i.test(reply.text))
      return { outcome: "done", message: reply.text };
    return { outcome: "failed", message: `未识别到 @chatuserfl_bot 的签到结果：${reply.text}` };
  }
  const botCredit = Number(success[1]);
  const balance = Number(success[2]);
  if (!Number.isFinite(botCredit) || !Number.isFinite(balance))
    return { outcome: "failed", message: "@chatuserfl_bot 返回了无效的签到额度" };
  if (!session.refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 ChatflowsAI 网页 refresh token" };
  const api = connectSub2ApiSession(ctx, session, {
    panel: panelURL(ctx.baseURL),
    refreshUrl: "api/v1/auth/refresh",
    userUI: true,
    expires: true,
    valid: tokens => tokens.accessToken !== "" && typeof tokens.accessExpiresAt === "number"
      && tokens.accessExpiresAt > Date.now() + 30_000,
  });
  if (!await api.ensure())
    return { outcome: "failed", message: "ChatflowsAI refresh token 换取 access token 失败，请检查 refresh token" };
  const call = (path: string, method = "GET") => api.call(path, method);

  const status = await call("api/checkin/status");
  if (!status.ok) return failure(status);
  const state = status.data!;
  const until = timestamp(state.next_reset_at);
  if (state.enabled === false) return { outcome: "inactive", message: "ChatflowsAI 每日签到已暂停", ...(until ? { until } : {}) };
  if (typeof state.checked_in !== "boolean" || typeof state.can_checkin !== "boolean")
    return { outcome: "failed", message: "ChatflowsAI 签到状态返回异常" };
  if (state.checked_in) return { outcome: "done", message: "本轮已签到", ...(until ? { until } : {}),
    ...(Number.isInteger(state.streak) && state.streak >= 0 ? { streak: state.streak } : {}) };
  if (!state.can_checkin) return { outcome: "ineligible", message: "ChatflowsAI 本轮暂不能签到", ...(until ? { until } : {}) };

  const claim = await call("api/checkin", "POST");
  if (!claim.ok) return failure(claim);
  const credit = amount(claim.data!.amount);
  if (credit === undefined) return { outcome: "failed", message: "ChatflowsAI 签到响应缺少有效奖励金额" };
  const confirmed = await call("api/checkin/status");
  const claimUntil = timestamp(confirmed.ok ? confirmed.data!.next_reset_at : undefined) ?? until;
  const streak = confirmed.ok && Number.isInteger(confirmed.data!.streak) && confirmed.data!.streak >= 0
    ? confirmed.data!.streak : undefined;
  return { outcome: "claimed", credit: botCredit, message: reply.text,
    ...(claimUntil ? { until: claimUntil } : {}), ...(streak === undefined ? {} : { streak }) };
});
