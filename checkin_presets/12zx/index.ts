import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WAF_BROWSER_UA } from "wafer-ts";
import { definePreset, type CheckinResult, type JsonObject, type PresetContext } from "../../src/lib/checkin/sdk.ts";
import { solveQuotaTurnstile, TurnstileError } from "./turnstile.ts";

const ORIGIN = "https://www.12zx.net";
const OFFER_ID = "public-ai";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim()) { const n = Number(value); return Number.isFinite(n) ? n : null; }
  return null;
};
const dayOf = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
function normalizeDate(value: unknown) {
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    const day = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
    if (day) return `${day[1]}-${day[2]}-${day[3]}`;
    const time = Date.parse(text);
    if (Number.isFinite(time)) return dayOf(time);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return dayOf(value < 1e12 ? value * 1000 : value);
  return "";
}
const sameDay = (value: unknown, today: string) => normalizeDate(value) === today;

function authCookie(value: unknown) {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw || raw.length > 16_384 || /[\r\n]/.test(raw)) return "";
  // Raw cookies are copied from the site; reject obvious model API keys or JSON.
  if (/^sk-/.test(raw) || raw.startsWith("{") || raw.startsWith("[")) return "";
  const pairs = raw.split(";").map((part) => part.trim()).filter(Boolean);
  if (!pairs.length || pairs.some((pair) => !/^[^=;\s]+\s*=\s*[^;]*$/.test(pair))) return "";
  return pairs.join("; ");
}

function profileOf(data: unknown): JsonObject {
  if (!object(data)) return {};
  const inner = object(data.data) ? data.data : undefined;
  return (inner && object(inner.user) ? inner.user : undefined)
    ?? (object(data.user) ? data.user : undefined)
    ?? inner ?? data;
}

async function offerChoice(offers: unknown, account: JsonObject, ctx: PresetContext) {
  const offer = (Array.isArray(offers) ? offers : []).find((item) => object(item) && item.id === OFFER_ID);
  if (!object(offer)) return { message: "兑换页未提供公益 AI 兑换项；未提交兑换" };
  if (offer.linked === false) return { message: "请先在 12ZX 兑换页关联公益站账号；未提交兑换" };
  if (offer.pending === true) return { message: "上一笔兑换仍在处理中；未提交新兑换" };
  if (offer.online === false || offer.enabled === false) return { message: "公益 AI 兑换暂不可用；未提交兑换" };
  const level = num(account.level) ?? 0;
  const minLevel = num(offer.minLevel) ?? 0;
  if (level < minLevel) return { message: `当前等级 Lv.${level} 未达到兑换要求 Lv.${minLevel}；未提交兑换` };
  if (num(offer.remainingToday) === 0) return { message: "今日兑换次数已达上限；未提交兑换" };
  const stock = num(offer.remainingStock);
  if (stock !== null && stock < 1) return { message: "兑换库存不足；未提交兑换" };
  const maxPoints = Math.floor(num(offer.maxPoints) ?? 0);
  if (!Number.isFinite(maxPoints) || maxPoints < 1) return { message: "没有可用算力可兑换" };
  const rate = num(offer.rate);
  if (rate === null || rate <= 0) return { message: "兑换报价无效；未提交兑换" };
  let points = maxPoints;
  if (ctx.targetBalance !== undefined) {
    let balance: number;
    try {
      balance = await ctx.queryBalance();
    } catch {
      return { failed: true, message: "公益站余额查询失败；未提交兑换" };
    }
    if (balance >= ctx.targetBalance) return { message: `公益站余额 ${balance} $ 已达到维持余额 ${ctx.targetBalance} $；跳过兑换` };
    // Exchange accepts whole points. Round up to cover the deficit, tolerating
    // floating point noise at an exact whole-point boundary.
    const needed = Math.min(maxPoints, (ctx.targetBalance - balance) / rate);
    points = Math.max(1, Math.ceil(needed - Number.EPSILON * Math.abs(needed) * 4));
  }
  return {
    request: { expectedUserId: account.userId, id: OFFER_ID, points, units: points * rate, requestId: randomUUID() },
  };
}

function matchesOrder(order: unknown, request: JsonObject) {
  if (!object(order) || order.requestId !== request.requestId) return false;
  return order.id === request.id && Number(order.points) === Number(request.points) && Number(order.units) === Number(request.units);
}

type Pending = { request: JsonObject; day: string };
type StoredState = { pending?: Pending | null };

async function loadState(ctx: PresetContext): Promise<StoredState> {
  const root = join(ctx.stateDir, "checkin-state");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const file = join(root, `${createHash("sha256").update(`${ctx.id}\n${ctx.credential}`).digest("hex").slice(0, 32)}.json`);
  const value = JSON.parse(await readFile(file, "utf8").catch(() => "{}")) as unknown;
  return object(value) ? value as StoredState : {};
}

async function saveState(ctx: PresetContext, state: StoredState) {
  const root = join(ctx.stateDir, "checkin-state");
  const file = join(root, `${createHash("sha256").update(`${ctx.id}\n${ctx.credential}`).digest("hex").slice(0, 32)}.json`);
  await writeFile(file, JSON.stringify(state), { mode: 0o600 });
}

async function renewBalance(ctx: PresetContext) {
  const messages: string[] = [];
  let outcome: "failed" | "captcha" | undefined;
  let until: number | undefined;
  const credentials = ctx.balanceCredentials;
  let site: Promise<JsonObject> | undefined;
  const request = async (path: string, headers: Headers, body?: JsonObject) => {
    ctx.signal.throwIfAborted();
    const response = await ctx.fetch(new URL(path, "https://api.12zx.net"), {
      method: body === undefined ? "GET" : "POST", redirect: "error", headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload: unknown = await response.json();
    if (!response.ok || !object(payload) || payload.success !== true || !object(payload.data)) throw new Error("公益站请求失败");
    return payload.data;
  };
  const summary = async (headers: Headers) => {
    const data = await request("/api/user/self/public-quota/summary", headers);
    const balance = num(data.balance), expiresAt = num(data.nearest_expiry_at);
    if (balance === null || expiresAt === null || expiresAt < 0 || expiresAt * 1000 > 8640000000000000
      || typeof data.quota_renew_locked !== "boolean") throw new Error("公益余额到期信息无效");
    return { balance, expiresAt, locked: data.quota_renew_locked };
  };
  for (const [index, credential] of credentials.entries()) {
    const prefix = credentials.length > 1 ? `余额账号 ${index + 1}：` : "";
    const headers = new Headers({ accept: "application/json", authorization: credential.key,
      referer: "https://api.12zx.net/dashboard", "user-agent": WAF_BROWSER_UA });
    if (credential.userId !== undefined) headers.set("new-api-user", credential.userId);
    try {
      const before = await summary(headers);
      if (before.balance <= 0 || before.expiresAt === 0) {
        messages.push(`${prefix}没有可续期的公益余额`);
        continue;
      }
      if (before.locked) {
        outcome = "failed";
        messages.push(`${prefix}公益余额续期已锁定`);
        continue;
      }
      const siteHeaders = new Headers({ accept: "application/json", "user-agent": WAF_BROWSER_UA });
      const status = await (site ??= request("/api/status", siteHeaders));
      const siteKey = typeof status.turnstile_site_key === "string" ? status.turnstile_site_key.trim() : "";
      if (!siteKey) throw new Error("公益站缺少 Turnstile 配置");
      const { token, userAgent } = await solveQuotaTurnstile(ctx, siteKey);
      const postHeaders = new Headers(headers);
      postHeaders.set("content-type", "application/json");
      postHeaders.set("origin", "https://api.12zx.net");
      postHeaders.set("x-turnstile-token", token);
      postHeaders.set("user-agent", userAgent);
      const data = await request("/api/user/self/public-quota/renew", postHeaders, {});
      const lots = num(data.renewed_lots);
      if (lots === null || !Number.isSafeInteger(lots) || lots < 0) throw new Error("公益余额续期返回无效结果");
      const after = await summary(headers);
      if (lots > 0 && (after.balance <= 0 || after.expiresAt <= 0 || after.expiresAt < before.expiresAt)) throw new Error("公益余额续期结果未确认");
      if (after.expiresAt > 0) until = Math.min(until ?? Infinity, after.expiresAt);
      messages.push(`${prefix}${lots > 0 ? `公益余额已续期 24 小时（${lots} 笔）` : "没有可续期的公益余额"}`);
    } catch (error) {
      ctx.signal.throwIfAborted();
      if (error instanceof TurnstileError) {
        outcome ??= "captcha";
        messages.push(`${prefix}${error.message}`);
      } else {
        outcome = "failed";
        messages.push(`${prefix}公益余额续期失败或结果未确认，请检查 balance_key 和公益站状态后重试`);
      }
    }
  }
  return { messages, outcome, until: until === undefined || outcome ? undefined : new Date(until * 1000).toISOString() };
}

export default definePreset({
  // The 12ZX login form requires a visual captcha, so this preset uses the browser
  // session cookie from www.12zx.net instead of account credentials.
  async run(ctx) {
    const cookie = authCookie(ctx.credential);
    if (!cookie) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 12ZX 官网登录后的 Cookie（不是 sk- 模型令牌）" };
    ctx.redact(cookie);
    const today = dayOf();
    const state = await loadState(ctx);
    const request = async (path: string, method = "GET", body?: unknown) => {
      ctx.signal.throwIfAborted();
      const headers = new Headers({ accept: "application/json", cookie, referer: `${ORIGIN}/`, "user-agent": USER_AGENT });
      if (body !== undefined) headers.set("content-type", "application/json");
      const response = await ctx.fetch(new URL(path, ORIGIN), { method, redirect: "error", headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      let payload: JsonObject | undefined;
      try { payload = await response.json() as JsonObject; } catch { /* Never expose upstream bodies. */ }
      return { status: response.status, ok: response.ok, payload };
    };
    const unauthorized = (status: number) => status === 401 || status === 403;

    const initialResult = await request("/api/auth/user");
    if (!initialResult.ok) {
      return unauthorized(initialResult.status)
        ? { outcome: "failed", message: "12ZX 登录已失效或 Cookie 无效，请重新登录 12zx.net 后更新对应 API key 的 cred" }
        : { outcome: "failed", message: "读取 12ZX 用户信息失败，请稍后重试" };
    }
    const initial = profileOf(initialResult.payload);
    const userId = String(initial.id ?? initial.userId ?? initial.email ?? initial.username ?? "").trim();
    if (!userId) return { outcome: "failed", message: "12ZX 用户信息缺少账号标识，无法确认签到状态" };

    const userProfile = async () => {
      for (const path of [`/api/users/${encodeURIComponent(userId)}`, `/api/users/${encodeURIComponent(userId)}/stats`]) {
        const result = await request(path);
        if (result.ok && object(result.payload)) return profileOf(result.payload);
      }
      return null;
    };

    let current = initial;
    let checkedToday = sameDay(current.last_checkin_date, today) || current.checked_in_today === true;
    if (!checkedToday) {
      const detail = await userProfile().catch(() => null);
      if (detail) {
        current = { ...current, ...detail };
        checkedToday = sameDay(current.last_checkin_date, today) || current.checked_in_today === true;
      }
    }

    let claimed = false, awarded: number | null = null, note = "";
    if (!checkedToday) {
      const claim = await request("/api/users/me/checkin", "POST");
      if (claim.ok && claim.payload?.success !== false) {
        claimed = true;
        const body = object(claim.payload?.data) ? claim.payload.data : claim.payload;
        awarded = num(body?.awarded_points ?? body?.reward_points ?? body?.reward ?? body?.added_points ?? body?.points_awarded);
      } else if (unauthorized(claim.status)) {
        return { outcome: "failed", message: "12ZX 登录已失效，请重新登录 12zx.net 后更新对应 API key 的 cred" };
      } else {
        note = `签到未确认：${typeof claim.payload?.message === "string" ? claim.payload.message : `HTTP ${claim.status}`}`;
      }
    }

    const after = await userProfile().catch(() => null) ?? current;
    const pointsAfter = num(after.points);
    let exchangeMessage = "";
    let exchangeFailed = false;
    const pending = object(state.pending) && object(state.pending.request) ? state.pending as Pending : undefined;
    const exchangeGet = await request("/api/user/exchange?page=1");
    if (!exchangeGet.ok || !object(exchangeGet.payload)) {
      exchangeFailed = exchangeGet.ok || !unauthorized(exchangeGet.status) ? true : false;
      exchangeMessage = unauthorized(exchangeGet.status) ? "兑换信息读取失败：登录已失效" : "兑换信息读取失败";
    } else {
      const orders = Array.isArray(exchangeGet.payload.orders) ? exchangeGet.payload.orders : [];
      let request_: JsonObject | undefined;
      let sawExisting = false;
      if (pending) {
        const existing = orders.find((order) => matchesOrder(order, pending.request));
        if (existing) {
          sawExisting = true;
          if (existing.status === "applied") exchangeMessage = `上次兑换已到账：${pending.request.points} 算力 → ${pending.request.units} $（公益站）`;
          else if (existing.status === "pending") exchangeMessage = "上次兑换仍在处理中，稍后会继续确认";
          await saveState(ctx, { ...state, pending: null });
        }
      }
      let choice: { message?: string; request?: JsonObject; failed?: boolean } | undefined;
      if (!sawExisting && !pending) {
        const account = object(exchangeGet.payload.account) ? exchangeGet.payload.account : after;
        choice = await offerChoice(exchangeGet.payload.offers, account, ctx);
        exchangeFailed = choice.failed === true;
        request_ = choice.request;
      } else if (!sawExisting) request_ = pending!.request;
      if (request_) {
        if (!sawExisting) await saveState(ctx, { ...state, pending: { request: request_, day: today } });
        const post = await request("/api/user/exchange", "POST", request_).catch(() => null);
        if (!post) {
          exchangeFailed = true;
          exchangeMessage = "兑换结果暂未确认，下次执行会用同一请求确认，不会重复扣减算力";
        } else if (post.status === 400 || post.status === 409 || post.status === 422) {
          await saveState(ctx, { ...state, pending: null });
          exchangeFailed = true;
          exchangeMessage = `兑换被拒绝：${typeof post.payload?.error === "string" ? post.payload.error : typeof post.payload?.message === "string" ? post.payload.message : `HTTP ${post.status}`}`;
        } else if (unauthorized(post.status)) {
          await saveState(ctx, { ...state, pending: null });
          exchangeFailed = true;
          exchangeMessage = "兑换请求认证失败：12ZX 登录已失效或 Cookie 无效";
        } else if (!post.ok) {
          exchangeMessage = "兑换结果暂未确认，下次执行会用同一请求确认，不会重复扣减算力";
        } else {
          const order = object(post.payload?.data) ? post.payload.data : post.payload;
          if (!matchesOrder(order, request_) || !["applied", "pending"].includes(String(order?.status ?? ""))) {
            exchangeMessage = "兑换返回与请求不一致，结果暂未确认，不会重复扣减算力";
          } else {
            await saveState(ctx, { ...state, pending: null });
            if (order?.status === "pending") exchangeMessage = `兑换已提交，处理中：${request_.points} 算力 → ${request_.units} $（公益站）`;
            else exchangeMessage = `已兑换 ${request_.points} 算力 → ${request_.units} $（公益站）`;
          }
        }
      } else if (choice?.message) exchangeMessage = choice.message;
    }

    const renewal = await renewBalance(ctx);
    const parts: string[] = [];
    if (claimed) parts.push(`签到成功${awarded !== null ? `，获得 ${awarded} 算力` : ""}`);
    else if (note) parts.push(note);
    else parts.push("今天已经签到过");
    if (pointsAfter !== null) parts.push(`当前 ${pointsAfter} 算力`);
    if (exchangeMessage) parts.push(exchangeMessage);
    parts.push(...renewal.messages);
    return {
      outcome: renewal.outcome ?? (claimed ? "claimed" : note || exchangeFailed ? "failed" : "done"),
      message: `12ZX：${parts.join("；")}。`.slice(0, 2000),
      ...(renewal.until === undefined ? {} : { until: renewal.until }),
    } satisfies CheckinResult;
  },
});
