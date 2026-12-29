import { connectSub2ApiSession, definePanelPreset } from "../../src/lib/checkin/sdk.ts";

const bot = { username: "@iosiosai_bot", botId: "9206466789" };
const panel = new URL("https://api.duduplus.cv/api/v1/");
const redeemHeaders = {
  accept: "application/json, text/plain, */*",
  "accept-language": "zh",
  origin: panel.origin,
  referer: `${panel.origin}/redeem`,
  "x-user-ui-request": "1",
};

function redemptionCode(text: string) {
  // Telegram rawText omits inline-code markup. Copied Markdown may retain it.
  // The bot's own check-in reply uses a 32-char hex code; only a custom labelled
  // reply with no bot markers may carry a shorter non-hex code.
  const pointsReply = /(?:积分|積分|面值|累计)/.test(text);
  const standard = /^\s*[`*]*([A-Fa-f0-9]{32}|[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{8}){3})[`*]*\s*[。！]?\s*$/;
  const dynamic = /^\s*[`*]*([A-Za-z0-9][A-Za-z0-9_-]{7,127})[`*]*\s*[。！]?\s*$/;
  let code: string | undefined;
  let afterLabel = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const label = /(?:兑换码|兌換碼|卡密|rede(?:em|mption)\s*code)\s*(?:[（(][^）)\r\n]{0,60}[）)])?\s*(?:是|为|[:：])?\s*/i.exec(line);
    const value = label ? line.slice(label.index + label[0].length) : line;
    const labelled = !!label || afterLabel;
    afterLabel = !!label && !value;
    const candidate = standard.exec(value)?.[1] ?? (labelled && !pointsReply ? dynamic.exec(value)?.[1] : undefined);
    if (!candidate) continue;
    if (code && code !== candidate) return;
    code = candidate;
  }
  return code;
}

export default definePanelPreset(async (ctx, session) => {
  if (!ctx.telegram) return { outcome: "ineligible", message: "请为当前账号或密钥池选择已登录的 Telegram 账号（telegramAccount）" };
  if (!session.refreshToken) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写网页 refresh token" };
  const api = connectSub2ApiSession(ctx, session, { panel });
  if (!await api.ensure()) return { outcome: "failed", message: "网页会话刷新失败，请更新对应 API key 的 cred 或重新登录站点" };
  const call = (path: string, method = "GET", body?: { code: string }) => api.call(path, method, body, { headers: redeemHeaders });

  const sent = await ctx.telegram.sendMessage(bot, "/checkin");
  const reply = await ctx.telegram.waitForReply(bot, sent.id);
  const code = redemptionCode(reply.text);
  if (!code) {
    if (/(?:已(?:经)?签(?:过)?到|已签过|already checked in)/i.test(reply.text))
      return { outcome: "done", message: "机器人提示今天已签到，请在 iOSAI 确认兑换记录" };
    return { outcome: "failed", message: "未识别到唯一兑换码，请查看 @iosiosai_bot 的回复" };
  }

  try {
    const result = await call("redeem", "POST", { code });
    if (result.status === 401 || result.status === 403)
      return { outcome: "failed", message: "iOSAI 网页认证失败，请更新 cred 并手动兑换本次签到码" };
    if (result.ok && result.data && typeof result.data.type === "string" && result.data.type) {
      const { type, value } = result.data;
      return { outcome: "claimed", message: "iOSAI 签到并兑换成功",
        ...(type === "balance" && Number.isFinite(value) && value >= 0 ? { credit: value } : {}) };
    }
  } catch (error) {
    if (ctx.signal.aborted) throw error;
  }
  return { outcome: "failed", message: "未确认兑换成功，请核对 iOSAI 兑换记录和 @iosiosai_bot 的回复" };
});
