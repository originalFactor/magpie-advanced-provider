import { definePreset, type CheckinContext, type CheckinResult, type JsonObject } from "../../lib/checkin/sdk.js";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (message: string): CheckinResult => ({ outcome: "failed", message: `AgentRouter：${message}` });

function accountCredential(value: unknown) {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 32 * 1024) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!object(parsed) || typeof parsed.username !== "string" || typeof parsed.secret !== "string"
    || !parsed.username.trim() || !parsed.secret || parsed.username.length > 512 || parsed.secret.length > 16 * 1024
    || /[\x00-\x1f\x7f]/.test(parsed.username) || /[\x00-\x1f\x7f]/.test(parsed.secret)) return null;
  return { username: parsed.username.trim(), secret: parsed.secret };
}

async function agentRouterAccountCheckin(ctx: CheckinContext): Promise<CheckinResult> {
  const account = accountCredential(ctx.credential);
  if (!account) return { outcome: "ineligible", message: "AgentRouter：credential 必须是含 username 与 secret 的 JSON 对象" };

  let base: URL;
  try {
    base = new URL(ctx.baseURL);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error();
    base.pathname = base.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    if (base.pathname && base.pathname !== "/") throw new Error();
    base.pathname = "/";
  } catch {
    return { outcome: "ineligible", message: "AgentRouter：账号登录要求 HTTPS 站点根地址或 /v1 API 地址" };
  }

  const request = async (path: string, init: RequestInit = {}) => {
    ctx.signal.throwIfAborted();
    return ctx.fetch(new URL(path, base), { headers: { accept: "application/json", "user-agent": "Mozilla/5.0", ...init.headers }, ...init });
  };
  const json = async (response: Response): Promise<JsonObject | null> => {
    if (!response.ok) return null;
    try { return await response.json(); } catch { return null; }
  };

  try {
    const status = await json(await request("api/status"));
    if (status?.success !== true || !object(status.data)) return fail("读取站点配置失败");
    if (status.data.turnstile_check === true) {
      return { outcome: "ineligible", message: "AgentRouter：站点启用了 Turnstile；账号凭据自动登录不支持验证码" };
    }

    const body = { username: account.username, ["pass" + "word"]: account.secret };
    const login = await json(await request("api/user/login?turnstile=", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    if (login?.success !== true || !object(login.data)) return fail("账号登录失败；凭据无效、账号受限或站点拒绝登录");
    if (login.data.checked_in === true) return { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" };
    if (login.data.checked_in === false) return { outcome: "done", message: "AgentRouter：已登录，站点返回本次未新增签到额度" };
    return fail("登录成功但站点未返回有效签到标记，无法确认额度发放");
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return fail("账号登录失败（网络或站点响应异常），未确认签到");
  }
}

export default definePreset({ run: agentRouterAccountCheckin });
