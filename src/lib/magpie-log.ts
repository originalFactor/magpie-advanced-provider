import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";

async function appLogPath() {
  const windows = process.platform === "win32";
  const { stdout } = await promisify(execFile)(windows ? "magpie.exe" : "magpie", ["log", "--path"], {
    windowsHide: true, timeout: 3000, env: windows ? { ...process.env, MAGPIE_COM: "1" } : process.env,
  });
  const path = stdout.trim();
  if (!isAbsolute(path) || /[\r\n]/.test(path)) throw new Error("Magpie 日志路径无效");
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  return path;
}

// 插件托管服务首次诊断时定位日志，每批重新打开以跟随轮转。
export function createMagpieLog() {
  let path: string | undefined;
  let retryAt = 0;
  let pending = "";
  let writing: Promise<void> | undefined;
  async function drain() {
    try {
      path ??= await appLogPath();
      while (pending) {
        const batch = pending;
        await appendFile(path, batch, { mode: 0o600 });
        pending = pending.slice(batch.length);
      }
    } catch {
      retryAt = Date.now() + 60000;
      console.warn("[magpie-advanced-provider] 无法写入 Magpie 日志，诊断信息输出到 stderr");
      console.error(pending.trimEnd());
      pending = "";
    } finally {
      writing = undefined;
    }
  }
  return {
    write(line: string) {
      if (Date.now() < retryAt || pending.length >= 4 * 1024 * 1024) { console.error(line); return; }
      pending += line + "\n";
      writing ??= drain();
    },
    flush: () => writing,
  };
}
