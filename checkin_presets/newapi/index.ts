import { definePreset, isObject, type CheckinContext, type CheckinResult, type CheckinSession } from "../../src/lib/checkin/sdk.ts";

const QUOTA_UNIT = 500_000;

function siteRoot(baseURL: string): URL | undefined {
  try {
    const root = new URL(baseURL);
    if (root.protocol !== "https:") return;
    root.pathname = root.pathname.replace(/\/v1\/?$/i, "").replace(/\/+$/, "") + "/";
    root.search = "";
    root.hash = "";
    return root;
  } catch {
    return;
  }
}

function refreshValue(value: string): string | undefined {
  const raw = value.trim().replace(/^new_api_refresh=/i, "").split(";", 1)[0].trim();
  const separator = raw.indexOf(".");
  return separator > 0 && separator < raw.length - 1 && !/\s/.test(raw) ? raw : undefined;
}

function credentials(value: string): Pick<CheckinSession, "accessToken" | "refreshToken"> | undefined {
  let data: unknown = { access_token: value };
  if (value.trim().startsWith("{")) {
    try { data = JSON.parse(value); } catch { return; }
  }
  if (!isObject(data) || typeof data.access_token !== "string") return;
  const accessToken = data.access_token.trim().replace(/^Bearer\s+/i, "").trim();
  if (!accessToken || /[\s;{}\[\]\x00-\x1f\x7f]/.test(accessToken)) return;
  if (data.new_api_refresh !== undefined && typeof data.new_api_refresh !== "string") return;
  const refreshToken = data.new_api_refresh?.trim() ? refreshValue(data.new_api_refresh) : "";
  if (refreshToken === undefined) return;
  return { accessToken, refreshToken };
}

function rotatedRefresh(response: Response, current: string): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const values = headers.getSetCookie?.() ?? (headers.get("set-cookie") ? [headers.get("set-cookie")!] : []);
  for (const value of values) {
    const match = /(?:^|,\s*)new_api_refresh=([^;,\s]+)/i.exec(value);
    if (match?.[1]) return match[1];
  }
  return current;
}

function failure(message: string): CheckinResult {
  return { outcome: "failed", message: "NewAPI通用：" + message };
}

async function refresh(ctx: CheckinContext, session: CheckinSession, root: URL): Promise<boolean> {
  const token = refreshValue(session.refreshToken);
  if (!token) return false;
  const sid = token.split(".", 1)[0];
  const response = await ctx.fetch(new URL("api/user/auth/refresh", root), {
    method: "POST",
    redirect: "error",
    headers: {
      accept: "application/json",
      "cache-control": "no-cache, no-store",
      cookie: "new_api_refresh=" + token + "; new_api_has_session=1",
      "x-auth-session": sid,
    },
  });
  if (!response.ok) return false;
  let body: unknown;
  try { body = await response.json(); } catch { return false; }
  const envelope = isObject(body) ? body : undefined, data = isObject(envelope?.data) ? envelope.data : undefined;
  const nextAccess = data?.access_token, nextSid = isObject(data?.session) ? data.session.sid : undefined;
  if (envelope?.success !== true || typeof nextAccess !== "string" || !nextAccess.trim()
    || typeof nextSid !== "string" || !nextSid.trim()) return false;
  await session.save!({ accessToken: nextAccess.trim(), refreshToken: rotatedRefresh(response, token) });
  return true;
}

function currentMonth() {
  const now = new Date();
  return String(now.getFullYear()) + "-" + String(now.getMonth() + 1).padStart(2, "0");
}

async function run(ctx: CheckinContext, session: CheckinSession): Promise<CheckinResult> {
  const root = siteRoot(ctx.baseURL);
  if (!root) return { outcome: "ineligible", message: "NewAPI通用：Base URL 无效" };
  let retried = false;

  const request = async (path: string, method = "GET") => ctx.fetch(new URL(path, root), {
    method,
    redirect: "error",
    headers: { accept: "application/json", authorization: "Bearer " + session.accessToken },
  });
  const authenticated = async (path: string, method = "GET", retry = true) => {
    let response = await request(path, method);
    if (response.status === 401 && session.refreshToken && !retried) {
      retried = true;
      if (await refresh(ctx, session, root) && retry) response = await request(path, method);
    }
    return response;
  };
  const status = await authenticated("api/user/checkin?month=" + currentMonth());
  if (status.status === 401) return failure("access_token 已失效，请更新 cred 中的访问令牌或 new_api_refresh");
  if (!status.ok) return failure("读取签到状态失败");
  let statusBody: unknown;
  try { statusBody = await status.json(); } catch { return failure("签到状态响应无效"); }
  const statusEnvelope = isObject(statusBody) ? statusBody : undefined;
  const stateData = isObject(statusEnvelope?.data) ? statusEnvelope.data : undefined, stats = isObject(stateData?.stats) ? stateData.stats : undefined;
  if (statusEnvelope?.success !== true || typeof stateData?.enabled !== "boolean")
    return failure("签到状态响应无效");
  if (!stateData.enabled) return { outcome: "inactive", message: "NewAPI通用：站点未开放签到" };
  if (typeof stats?.checked_in_today !== "boolean") return failure("签到状态响应无效");
  if (stats.checked_in_today) return { outcome: "done", message: "NewAPI通用：今日已签到" };

  const claim = await authenticated("api/user/checkin", "POST", false);
  if (!claim.ok) return failure("签到请求失败");
  let claimBody: unknown;
  try { claimBody = await claim.json(); } catch { return failure("签到响应无效"); }
  const claimEnvelope = isObject(claimBody) ? claimBody : undefined, claimData = isObject(claimEnvelope?.data) ? claimEnvelope.data : undefined;
  const quota = claimData?.quota_awarded;
  if (claimEnvelope?.success !== true || (typeof quota !== "number" && typeof quota !== "string") || !Number.isFinite(Number(quota)) || Number(quota) < 0)
    return failure("签到响应缺少有效奖励");
  return { outcome: "claimed", message: "NewAPI通用：签到成功", credit: Number(quota) / QUOTA_UNIT };
}

export default definePreset({ async run(ctx) {
  const tokens = credentials(ctx.credential);
  if (!tokens) return { outcome: "ineligible", message: "NewAPI通用：cred 请填写 access_token，或包含 access_token 和可选 new_api_refresh 的 JSON 字符串" };
  ctx.redact(tokens.accessToken);
  ctx.redact(tokens.refreshToken);
  if (!tokens.refreshToken) return run(ctx, tokens);
  return ctx.withSession((context, session) => {
    if (!session.accessToken) Object.assign(session, tokens);
    return run(context, session);
  }, (credential, refreshToken) => {
    const value = JSON.parse(credential);
    return refreshValue(value.new_api_refresh) === refreshToken ? credential : JSON.stringify({ ...value, new_api_refresh: refreshToken });
  });
} });
