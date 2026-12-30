import { createPatchrightTurnstileSolver, WaferError } from "wafer-ts";
import type { PresetContext } from "../../src/lib/checkin/sdk.ts";

export class TurnstileError extends Error {}

const solver = createPatchrightTurnstileSolver({ channel: "chromium", headless: true, timeoutMs: 60_000 });

export async function solveQuotaTurnstile(ctx: PresetContext, siteKey: string) {
  try {
    const result = await solver.solve({
      url: "https://api.12zx.net/dashboard", siteKey, action: "quota_renew", signal: ctx.signal,
    });
    ctx.redact(result.token);
    return result;
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (error instanceof WaferError && error.code === "ERR_BROWSER_SOLVER_UNAVAILABLE")
      throw new TurnstileError("无法加载续期验证浏览器，请检查 patchright 依赖并执行 pnpm exec patchright install chromium");
    throw new TurnstileError("Turnstile 自动验证超时或失败，请检查浏览器环境或在公益站完成验证");
  }
}
