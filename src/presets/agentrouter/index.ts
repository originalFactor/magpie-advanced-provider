import { definePreset, type PresetContext, type CheckinResult, type JsonObject } from "../../lib/checkin/sdk.js";

const SESSION_NAMES = ["user_session", "__Host-user_session_same_site"];
const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (message: string): CheckinResult => ({ outcome: "failed", message: `AgentRouter：${message}` });

function githubCookie(value: unknown) {
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > 32 * 1024 || /[\x00-\x1f\x7f]/.test(value)) return "";
  const cookie = value.trim().replace(/^Cookie:\s*/i, "");
  if (!cookie || cookie.includes("\r") || cookie.includes("\n")) return "";
  const pairs = cookie.split(";").map((part) => part.trim());
  if (pairs.some((part) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+=[\x21\x23-\x2b\x2d-\x3a\x3c-\x7e]*$/.test(part))) return "";
  const cookies = new Map(pairs.map((part) => [part.slice(0, part.indexOf("=")), part.slice(part.indexOf("=") + 1)]));
  return SESSION_NAMES.some((name) => cookies.get(name)) ? pairs.join("; ") : "";
}

function sessionCookie(response: Response) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""];
  for (const value of values) {
    const match = value.match(/(?:^|,\s*)session=([^;,\s]+)/i);
    if (match) return match[1];
  }
  return "";
}

async function agentRouterCheckin(ctx: PresetContext): Promise<CheckinResult> {
  const cookie = githubCookie(ctx.credential);
  if (!cookie) return { outcome: "ineligible", message: "AgentRouter：请在对应 API key 的 cred 字段填写有效的 GitHub 登录 Cookie" };

  let base: URL;
  try {
    base = new URL(ctx.baseURL);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error();
    base.pathname = base.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
    if (base.pathname && base.pathname !== "/") throw new Error();
    base.pathname = "/";
  } catch {
    return { outcome: "ineligible", message: "AgentRouter：自动签到要求 HTTPS 站点根地址或 /v1 API 地址" };
  }
  const siteRequest = async (path: string, stateCookie = "") => {
    ctx.signal.throwIfAborted();
    const response = await ctx.fetch(new URL(path, base), { headers: { accept: "application/json", "user-agent": "Mozilla/5.0",
      ...(stateCookie ? { cookie: `session=${stateCookie}` } : {}) } });
    let payload: JsonObject;
    try { payload = await response.json(); } catch { return { ok: false }; }
    return { ok: response.ok && payload?.success === true && (object(payload.data) || typeof payload.data === "string"), data: payload.data, session: sessionCookie(response) };
  };

  try {
    const status = await siteRequest("api/status");
    if (!status.ok) return fail("读取 OAuth 配置失败");
    if (!status.data.github_oauth || typeof status.data.github_client_id !== "string" || !status.data.github_client_id) {
      return { outcome: "ineligible", message: "AgentRouter：当前站点未启用 GitHub OAuth" };
    }
    const init = await siteRequest("api/oauth/state?mode=login");
    if (!init.ok || typeof init.data !== "string" || !init.data || !init.session) return fail("建立 OAuth 登录状态失败");
    const state = init.data, clientId = status.data.github_client_id;
    let url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({ client_id: clientId, state, scope: "user:email" }).toString();
    let callback;
    for (let hops = 0; hops < 5; hops++) {
      ctx.signal.throwIfAborted();
      const response = await ctx.fetchManualRedirect(url, { headers: { accept: "text/html", "user-agent": "Mozilla/5.0", cookie } });
      if (response.status === 200) return { outcome: "ineligible", message: "AgentRouter：GitHub 登录态失效或需要授权/二次验证，请在浏览器完成后更新 Cookie" };
      if (![301, 302, 303, 307, 308].includes(response.status)) return fail("GitHub OAuth 请求失败");
      const location = response.headers.get("location");
      if (!location) return fail("GitHub OAuth 响应无效");
      const next = new URL(location, url);
      if (next.protocol !== "https:" || next.username || next.password || next.hash) return fail("GitHub OAuth 重定向无效");
      if (next.origin === base.origin) {
        const codes = next.searchParams.getAll("code"), states = next.searchParams.getAll("state");
        if (next.pathname !== "/oauth/github" || states.length !== 1 || states[0] !== state || codes.length !== 1
          || !/^[A-Za-z0-9_-]{8,2048}$/.test(codes[0])) return fail("OAuth 回调校验失败");
        callback = next; break;
      }
      if (next.origin !== "https://github.com") return fail("GitHub OAuth 重定向目标无效");
      if (next.pathname !== "/login/oauth/authorize" || next.searchParams.get("client_id") !== clientId || next.searchParams.get("state") !== state) {
        return { outcome: "ineligible", message: "AgentRouter：GitHub 登录需要在浏览器完成授权或二次验证" };
      }
      url = next;
    }
    if (!callback) return fail("GitHub OAuth 重定向次数超限");
    const query = new URLSearchParams({ code: callback.searchParams.get("code")!, state, mode: "login" });
    const login = await siteRequest(`api/oauth/github?${query}`, init.session);
    if (!login.ok) return fail("兑换 OAuth 登录结果失败");
    if (login.data.checked_in === true) return { outcome: "claimed", message: "AgentRouter：站点确认本次登录签到成功，新增额度已到账" };
    if (login.data.checked_in === false) return { outcome: "done", message: "AgentRouter：已登录，站点返回本次未新增签到额度" };
    return fail("登录成功但站点未返回有效签到标记，无法确认额度发放");
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return fail("OAuth 登录失败（网络、站点响应或验证码异常），未确认签到");
  }
}

export default definePreset({ run: agentRouterCheckin });
