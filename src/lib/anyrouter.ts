import { accountCredential, type ProviderConfig } from "./provider-config.js";
import type { CheckinResult } from "./checkin/types.js";
import type { JsonObject } from "./types.js";

const ORIGIN = "https://anyrouter.top";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const ACW_KEY = "3000176000856006061501533003690027800375";
const ACW_ORDER = [
  15, 35, 29, 24, 33, 16, 1, 38, 10, 9, 19, 31, 40, 27, 22, 23, 25, 13, 6, 11,
  39, 18, 20, 8, 14, 21, 32, 26, 2, 30, 7, 4, 17, 5, 3, 28, 34, 37, 12, 36,
];
type Failure = { outcome: "failed" | "captcha" | "inactive" | "ineligible"; message: string; billingHeaders?: Headers };
const fail = (message: string, outcome: Failure["outcome"] = "failed"): Failure => ({ outcome, message: `AnyRouter：${message}` });

function signedCookie(html: string) {
  const arg1 = html.match(/\barg1\s*[:=]\s*(['"])([a-f0-9]{40})\1/i)?.[2];
  if (!arg1) return;
  const value = ACW_ORDER.map((position, i) =>
    (parseInt(arg1[position - 1], 16) ^ parseInt(ACW_KEY[i], 16)).toString(16)).join("");
  return `acw_sc__v2=${value}`;
}

export function anyRouterAccount(config: ProviderConfig, action: "checkin", signal: AbortSignal): Promise<CheckinResult>;
export function anyRouterAccount(config: ProviderConfig, action: "balance", signal: AbortSignal): Promise<{ balance: number } | Failure>;
export async function anyRouterAccount(config: ProviderConfig, action: "checkin" | "balance", signal: AbortSignal): Promise<CheckinResult | { balance: number }> {
  const account = accountCredential(config.cred);
  if (!account) return fail("请填写用户名和登录口令", "ineligible");
  const verification = fail("站点要求额外验证", "captcha");
  const options = { signal, redirect: "error", cache: "no-store", ...(config.http1Only === true ? { protocol: "http1.1" } : {}) } as const;
  const headers = new Headers({ accept: "application/json", "user-agent": USER_AGENT, origin: ORIGIN, referer: `${ORIGIN}/` });
  const request = async (path: string, method = "GET", body?: JsonObject): Promise<JsonObject | undefined> => {
    signal.throwIfAborted();
    const outgoing = new Headers(headers);
    if (body) outgoing.set("content-type", "application/json");
    const response = await fetch(new URL(path, ORIGIN), {
      ...options, method, headers: outgoing, body: JSON.stringify(body),
    });
    const html = response.headers.get("content-type")?.toLowerCase().includes("text/html");
    if (!response.ok || html) {
      void response.body?.cancel().catch(() => {});
      if (html) throw verification;
      return;
    }
    const result = await response.json();
    if (result?.success === true) return result.data;
  };

  try {
    signal.throwIfAborted();
    const home = await fetch(new URL("/", ORIGIN), {
      ...options, method: "GET", headers: new Headers({
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "en-US,en;q=0.9",
      }),
    });
    const cookie = signedCookie(await home.text());
    if (!cookie) return home.ok || home.status === 403 ? verification : fail("读取站点首页失败");
    headers.set("cookie", cookie);
    if (action === "balance") verification.billingHeaders = new Headers(headers);
    const site = await request("/api/status");
    if (!site) return fail("读取站点配置失败");
    if (site.turnstile_check === true) return verification;
    if (site.turnstile_check !== false || site.password_login_enabled !== true || site.password_login_encryption_enabled !== false)
      return fail("站点当前不支持账号自动登录", "ineligible");
    if (action === "checkin" && site.checkin_enabled !== true) return fail("站点未开放签到", "inactive");
    const unit = site.quota_per_unit;
    if (!Number.isFinite(unit) || unit < 1) return fail("额度换算比例无效");

    const login = await request("/api/user/login", "POST", { username: account.username, password: account.secret });
    if (!login) return fail("账号登录失败");
    const token = typeof login.access_token === "string" && login.access_token.trim();
    const id = login.user?.id;
    if (!Number.isSafeInteger(id) || id <= 0 || !token)
      return fail("登录未完成，请检查账号验证要求", "ineligible");
    headers.set("authorization", `Bearer ${token}`);
    headers.set("new-api-user", String(id));
    if (action === "balance") {
      const user = await request("/api/user/self");
      if (!user || user.id !== id || !Number.isFinite(user.quota)) return fail("未能确认账号额度");
      return { balance: user.quota / unit };
    }

    const state = await request("/api/user/checkin");
    if (state?.enabled === false) return fail("站点未开放签到", "inactive");
    const checked = state?.stats?.checked_in_today;
    if (state?.enabled !== true || typeof checked !== "boolean") return fail("未能确认今日签到状态");
    if (checked) return { outcome: "done", message: "AnyRouter：今日已签到" };
    const reward = await request("/api/user/checkin", "POST");
    const quota = reward?.quota_awarded;
    if (!Number.isFinite(quota) || quota < 0) return fail("未能确认签到奖励");
    return { outcome: "claimed", message: "AnyRouter：签到成功", credit: quota / unit };
  } catch (error) {
    if (error === verification) return verification;
    return fail(signal.aborted ? "请求超时" : "站点请求失败，未能确认结果");
  } finally {
    if (headers.has("authorization")) await request("/api/user/auth/logout", "POST").catch(() => {});
  }
}
