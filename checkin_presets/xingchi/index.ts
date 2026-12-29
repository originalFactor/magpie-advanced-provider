/*
 * Panel check-in / lottery flow adapted from magpie-plugin-xingchi/index.mjs.
 * MIT License
 * Copyright (c) 2026 postdare
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { setTimeout as delay } from "node:timers/promises";
import { connectSub2ApiSession, definePanelPreset, type CheckinResult } from "../../src/lib/checkin/sdk.ts";

const MAX_ACTIONS = 20;
const count = (value: unknown) => (typeof value === "number" || typeof value === "string" && value.trim())
  && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : undefined;

function failure(stage: string, response: { status: number; reason?: string }): CheckinResult {
  if (response.status === 401 || response.status === 403) return { outcome: "failed", message: "网页会话无效、已过期或无权限，请更新对应 API key 的 cred，必要时重新登录站点" };
  if (["CAPTCHA_REQUIRED", "TURNSTILE_REQUIRED"].includes(response.reason ?? "")) return { outcome: "captcha", message: "请在站点完成验证码后重试" };
  return { outcome: "failed", message: `${stage}失败，请检查站点状态后重试` };
}

// The panel tokens are sent only to the configured first base's panel path.
// No inference key, caller cookies, redirects or URL/key fallback.
export default definePanelPreset(async (ctx, session) => {
  const panel = new URL(ctx.baseURL);
  panel.pathname = `${panel.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/api/v1/`;
  panel.search = ""; panel.hash = "";
  if (!session.refreshToken)
    return { outcome: "ineligible", message: "请在对应 API key 的 cred 字段填写网页 refresh token" };
  const userAgent = ctx.headers.get("user-agent");
  const api = connectSub2ApiSession(ctx, session, { panel, ...(userAgent === null ? {} : { headers: { "user-agent": userAgent } }) });
  const call = (path: string, method = "GET") => api.call(path, method);
  if (!await api.ensure())
    return { outcome: "failed", message: "网页会话刷新失败，请更新对应 API key 的 cred 或重新登录站点" };
  // Only the explicit BUSY rejection can be retried. Network/unknown failures
  // after a POST may have committed an action, so never replay them here.
  const action = async (path: string) => {
    let response = await call(path, "POST");
    for (let i = 1; i < 3 && !response.ok && response.reason === "LOTTERY_BUSY"; i++) {
      await delay(400 * i, undefined, { signal: ctx.signal });
      response = await call(path, "POST");
    }
    return response;
  };

  const state = await call("user/checkin");
  if (!state.ok) return failure("读取签到状态", state);
  const status = state.data!;
  let result: CheckinResult;
  if (status.enabled === false) result = { outcome: "inactive", message: "站点当前没有开启每日签到活动" };
  else if (status.claimed_today === true) result = { outcome: "done", message: "今天已签到", streak: count(status.total_count) };
  else if (status.claimed_today === false) {
    const claim = await call("user/checkin", "POST");
    if (claim.ok) result = { outcome: "claimed", credit: count(claim.data!.amount ?? status.amount),
      streak: count(claim.data!.status?.total_count ?? status.total_count), message: "签到成功" };
    else if (claim.reason === "CHECKIN_ALREADY_CLAIMED") result = { outcome: "done", message: "今天已经签过到了" };
    else return failure("签到", claim);
  } else return { outcome: "failed", message: "签到状态返回异常" };

  let draws = 0, boxes = 0, balance = 0, dedicated = 0, problem: CheckinResult | undefined;
  // Read authoritative counts after each action, including newly won boxes.
  // Bound the work even if the server never decrements its counters.
  try {
    for (let step = 0; ; step++) {
      const wheel = await call("lottery");
      if (!wheel.ok) { problem = failure("读取抽奖状态", wheel); break; }
      if (wheel.data!.enabled === false) break;
      const tickets = count(wheel.data!.available_tickets), availableBoxes = count(wheel.data!.available_blind_boxes);
      if (tickets === undefined || availableBoxes === undefined) { problem = { outcome: "failed", message: "抽奖状态返回异常" }; break; }
      const dailyLimit = count(wheel.data!.daily_limit) ?? 0;
      const canDraw = tickets > 0 && !(count(wheel.data!.remaining_today) === 0
        || dailyLimit > 0 && (count(wheel.data!.draws_today) ?? 0) >= dailyLimit);
      if (!canDraw && availableBoxes === 0) break;
      if (step >= MAX_ACTIONS) { problem = { outcome: "failed", message: `达到单次 ${MAX_ACTIONS} 次活动动作上限，剩余次数请稍后重试` }; break; }
      if (step) await delay(400, undefined, { signal: ctx.signal });
      let path = "lottery/draw";
      if (availableBoxes > 0) {
        const info = await call("lottery/blind-box");
        if (!info.ok) { problem = failure("读取盲盒状态", info); break; }
        if (info.data!.enabled !== false) {
          const available = count(info.data!.available);
          if (available === undefined) { problem = { outcome: "failed", message: "盲盒状态返回异常" }; break; }
          if (available > 0) path = "lottery/blind-box/open";
        }
      }
      if (path === "lottery/draw" && !canDraw) break;
      const reward = await action(path);
      if (!reward.ok) {
        if (!["LOTTERY_NO_TICKET", "LOTTERY_DAILY_LIMIT", "BLIND_BOX_NO_CHANCE"].includes(reward.reason)) problem = failure("抽奖或开盲盒", reward);
        break;
      }
      const amount = count(reward.data!.prize_amount) ?? 0;
      if (path.endsWith("/open")) boxes++; else draws++;
      if (reward.data!.prize_kind === "balance") balance += amount;
      else if (reward.data!.prize_kind === "dedicated") dedicated += amount;
    }
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    problem = { outcome: "failed", message: "抽奖或开盲盒请求失败，请稍后重试" };
  }
  const messages = [result.message];
  if (draws) messages.push(`抽奖 ${draws} 次`);
  if (boxes) messages.push(`开盲盒 ${boxes} 个`);
  if (balance) messages.push(`活动获得 ${balance} 额度`);
  if (dedicated) messages.push(`获得 ${dedicated} 专属额度`);
  if (problem) messages.push(problem.message);
  const credit = (result.credit ?? 0) + balance;
  return { ...result, outcome: problem?.outcome ?? (draws || boxes ? "claimed" : result.outcome),
    ...(credit || result.credit !== undefined ? { credit } : {}), message: messages.join("；"),
    // Don't defer retries after a partial failure or cap; status reads make
    // a later invocation safe even when check-in already succeeded.
    ...(!problem && typeof status.next_claim_at === "string" ? { until: status.next_claim_at } : {}) };
});
