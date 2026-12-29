import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { definePreset, type CheckinResult, type JsonObject, type PresetContext } from "../../src/lib/checkin/sdk.ts";

const ORIGIN = "https://zenshi.cc.cd";
const SESSION_COOKIE = "zenshi_session";
const MAX_DRAWS_PER_RUN = 20;

function cookie(value: unknown) {
  const raw = typeof value === "string" ? value.trim() : "";
  const match = raw.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}\\s*=\\s*([^;\\s]+)`, "i"));
  const token = match?.[1] ?? (!raw.includes("=") && !raw.includes(";") ? raw : "");
  return /^[\x21-\x7e]{16,8192}$/.test(token) ? `${SESSION_COOKIE}=${token}` : "";
}

function nextShanghaiReset(now = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const day = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return new Date(Date.parse(`${day.year}-${day.month}-${day.day}T00:00:00+08:00`) + 86_400_000).toISOString();
}

function statusOf(payload: JsonObject | undefined): JsonObject | null {
  return payload?.checkin && typeof payload.checkin === "object" ? payload.checkin
    : payload && typeof payload === "object" ? payload : null;
}

function count(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

async function reserve(ctx: PresetContext, credential: string, cycle: string) {
  const root = join(ctx.stateDir, "checkin-attempts");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const id = createHash("sha256").update(`${ctx.id}\n${createHash("sha256").update(credential).digest("hex")}\n${cycle}`).digest("hex");
  try {
    const file = await open(join(root, `${id}.attempt`), "wx", 0o600);
    try { await file.sync(); } finally { await file.close(); }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw error;
  }
}

export default definePreset({
  async run(ctx) {
    const authCookie = cookie(ctx.credential);
    if (!authCookie) return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写 Zenshi 网页 Cookie（zenshi_session）" };
    ctx.redact(authCookie);
    const until = nextShanghaiReset();
    const request = async (path: string, method = "GET") => {
      ctx.signal.throwIfAborted();
      const response = await ctx.fetch(new URL(path, ORIGIN), { method, cache: "no-store", headers: {
        accept: "application/json", cookie: authCookie, referer: `${ORIGIN}/forum/api-keys`,
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
        ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}),
      }, ...(method === "POST" ? { body: "{}" } : {}) });
      let payload: JsonObject;
      try { payload = await response.json(); } catch { return { ok: false }; }
      return { ok: response.ok, payload };
    };

    const drawChests = async () => {
      try {
        let response = await request("/api/forum/raffle");
        let raffle = response.payload;
        let remaining = count(raffle?.chancesAvailable);
        if (!response.ok || !raffle?.today || typeof raffle.today !== "object" || remaining === undefined)
          return "宝箱状态无法确认，未开启";
        if (String(raffle.event?.status ?? "").toUpperCase() !== "ACTIVE") return "点数宝箱当前未开放";
        if (remaining <= 0) return "今日暂无可用免费宝箱机会";
        let opened = 0, points = 0;
        const limit = Math.min(remaining, MAX_DRAWS_PER_RUN);
        while (opened < limit && remaining > 0) {
          if (String(raffle.event?.status ?? "").toUpperCase() !== "ACTIVE")
            return opened ? `宝箱开启 ${opened} 次，确认获得 ${points} 点数；宝箱已关闭` : "点数宝箱当前未开放";
          const baseline = count(raffle.totalDraws);
          if (baseline === undefined) return opened ? `宝箱已开启 ${opened} 次；战报缺少总次数，停止后续开启` : "宝箱战报格式不符，未开启";
          if (!await reserve(ctx, authCookie, `${until}\nchest\n${baseline}`))
            return opened ? `宝箱已开启 ${opened} 次；上一笔结果未确认，不重复提交` : "上一笔宝箱结果未确认，不重复提交";

          let claim;
          try { claim = await request("/api/forum/raffle/draw", "POST"); } catch { /* Reconcile the possibly committed draw below. */ }
          let verified;
          try { verified = await request("/api/forum/raffle"); } catch { return "宝箱请求结果未知且战报无法读取；不重复提交"; }
          const current = verified.payload;
          remaining = count(current?.chancesAvailable);
          if (!verified.ok || !current?.today || remaining === undefined)
            return "宝箱请求结果未知且战报格式不符；不重复提交";
          const total = count(current.totalDraws);
          const draw = claim?.payload?.draw;
          const rows: JsonObject[] = Array.isArray(current.recentDraws) ? current.recentDraws : [];
          const drawConfirmed = total !== undefined && total > baseline
            || typeof draw?.id === "string" && rows.some((item) => item?.id === draw.id);
          if (!drawConfirmed) return "宝箱请求结果未确认；不重复提交";
          opened++;
          const awarded = claim?.payload?.draw?.pointsAwarded;
          if (typeof awarded === "number" && Number.isFinite(awarded) && awarded >= 0) points += awarded;
          raffle = current;
        }
        const summary = `宝箱开启 ${opened} 次，确认获得 ${points} 点数`;
        return remaining > 0 ? `${summary}；单次最多开启 ${MAX_DRAWS_PER_RUN} 次，仍有 ${remaining} 次机会` : summary;
      } catch {
        return "点数宝箱处理失败；签到状态不受影响";
      }
    };

    const finish = async (result: CheckinResult) => {
      const chest = await drawChests();
      return { ...result, message: [result.message, chest].filter(Boolean).join("；").slice(0, 2000) };
    };

    const account = await request("/api/forum/platform/account");
    if (!account.ok || !account.payload?.account) return { outcome: "failed", until, message: "尚未确认 Zenshi 平台账户绑定，未发出签到请求" };
    const initial = statusOf((await request("/api/forum/daily-checkin")).payload);
    if (!initial || typeof initial.claimed !== "boolean" || (initial.pending !== undefined && typeof initial.pending !== "boolean"))
      return { outcome: "failed", until, message: "Zenshi 签到状态格式不符，未发出签到请求" };
    if (initial.claimed) return finish({ outcome: "done", until, message: "今日已签到" });
    if (initial.pending === true) return finish({ outcome: "failed", until, message: "Zenshi 签到正在到账；本周期不会重复提交" });
    const reward = initial.rewardCents;
    if (typeof reward !== "number" || !Number.isFinite(reward) || reward < 0)
      return { outcome: "failed", until, message: "Zenshi 未返回签到奖励状态，未发出签到请求" };
    if (reward === 0) return finish({ outcome: "inactive", until, message: "当前 Zenshi 账户未开放每日签到" });
    try {
      if (!await reserve(ctx, authCookie, until)) return finish({ outcome: "failed", until, message: "当前周期已经尝试过签到，不重发；请到 Zenshi 核对" });
    } catch {
      return { outcome: "failed", until, message: "无法写入签到防重标记，未发出签到请求" };
    }
    let claim;
    try { claim = await request("/api/forum/daily-checkin", "POST"); } catch { /* POST may have committed; only read status again. */ }
    let after;
    try { after = statusOf((await request("/api/forum/daily-checkin")).payload); } catch { /* Preserve no-retry behavior. */ }
    if (after?.claimed === true) {
      const cents = [after.creditCents, after.rewardCents, claim?.payload?.creditCents, claim?.payload?.rewardCents]
        .find((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
      return finish({ outcome: "claimed", ...(cents === undefined ? {} : { credit: cents / 100 }), until, message: "Zenshi 已回读确认今日签到" });
    }
    if (after?.pending === true) return finish({ outcome: "failed", until, message: "Zenshi 签到已提交并正在到账；本周期不会重发" });
    if (claim && !claim.ok && /turnstile|captcha|人机验证/i.test(JSON.stringify(claim.payload)))
      return finish({ outcome: "captcha", until, message: "请到 Zenshi 网页完成人机验证与签到" });
    return finish({ outcome: "failed", until, message: "签到结果未确认，本周期不会重发；请在 Zenshi 网页核对" });
  },
});
