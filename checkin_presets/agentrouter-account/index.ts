import { newApiLogin, parseNewApiAccount } from "../../src/lib/checkin/sdk.ts";
import { definePreset, type CheckinContext, type CheckinResult } from "../../src/lib/checkin/sdk.ts";

const fail = (message: string): CheckinResult => ({ outcome: "failed", message: `AgentRouter：${message}` });

async function agentRouterAccountCheckin(ctx: CheckinContext): Promise<CheckinResult> {
  const account = parseNewApiAccount(ctx.credential);
  if (!account) return { outcome: "ineligible", message: "AgentRouter：credential 必须是含 username 与 secret 的 JSON 对象" };
  try {
    const login = await newApiLogin(ctx, {
      username: account.username, password: account.secret,
    });
    if (!login.ok) {
      if (login.invalidOrigin) return { outcome: "ineligible", message: `AgentRouter：${login.failure}` };
      if (login.captcha) return { outcome: "ineligible", message: "AgentRouter：站点启用了 Turnstile；账号凭据自动登录不支持验证码" };
      return fail("账号登录失败；凭据无效、账号受限或站点拒绝登录");
    }
    // The login endpoint doubles as the daily check-in: the site reports the outcome in its payload.
    const logged = login.payload;
    const checked = logged.checked_in;
    if (checked === true) return { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" };
    if (checked === false) return { outcome: "done", message: "AgentRouter：已登录，站点返回本次未新增签到额度" };
    return fail("登录成功但站点未返回有效签到标记，无法确认额度发放");
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return fail("账号登录失败（网络或站点响应异常），未确认签到");
  }
}

export default definePreset({ run: agentRouterAccountCheckin });
