import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { request } from "node:http";
import { spawn } from "node:child_process";
import { serviceDirectory, serviceVersion } from "./lib/service-contract.ts";
import { setDiagnosticWriter } from "./lib/diagnostics.ts";
import { createMagpieLog } from "./lib/magpie-log.ts";
import { startService } from "./lib/page-service.ts";

function parseArguments(args: string[]) {
  let port: number | undefined;
  let stop = false;
  let managed = false;
  for (const argument of args) {
    if (argument === "--stop") { stop = true; continue; }
    if (argument === "--managed") { managed = true; continue; }
    const match = /^--port=(\d+)$/.exec(argument);
    if (match && port === undefined) { port = Number(match[1]); continue; }
    throw new Error("用法：service [--port=端口] [--managed] [--stop]");
  }
  if (stop && port !== undefined) throw new Error("--stop 不能与 --port 同时使用");
  if (stop && managed) throw new Error("--stop 不能与 --managed 同时使用");
  return { port, stop, managed };
}

async function localRequest(port: number, path: string, method: string, token?: string) {
  const result = Promise.withResolvers<{ status: number; body: string }>();
  const req = request({ hostname: "127.0.0.1", port, path, method, headers: token ? { "x-service-token": token } : {} }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      if (body.length + chunk.length > 4096) { req.destroy(new Error("服务响应无效")); return; }
      body += chunk;
    });
    res.once("end", () => result.resolve({ status: res.statusCode ?? 0, body }));
    res.once("error", result.reject);
  });
  req.once("error", result.reject);
  req.setTimeout(2000, () => req.destroy(new Error("服务未运行")));
  req.end();
  return result.promise;
}

async function stopService(directory: string) {
  let connection: { port?: unknown; token?: unknown };
  try { connection = JSON.parse(await readFile(resolve(directory, "service.json"), "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("服务未运行");
    throw new Error("服务连接信息无效");
  }
  if (typeof connection.port !== "number" || !Number.isInteger(connection.port) || connection.port < 1 || connection.port > 65535 || typeof connection.token !== "string") throw new Error("服务连接信息无效");
  try {
    const health = await localRequest(connection.port, "/internal/health", "GET");
    const identity = JSON.parse(health.body);
    if (health.status !== 200 || identity.service !== "advanced-provider" || identity.version !== serviceVersion) throw new Error("服务身份无效");
    const response = await localRequest(connection.port, "/internal/stop", "POST", connection.token);
    if (response.status !== 202) throw new Error("服务未运行");
  } catch { throw new Error("服务未运行"); }
}

async function main() {
  const { port, stop, managed } = parseArguments(process.argv.slice(2));
  const directory = serviceDirectory();
  if (stop) { await stopService(directory); return; }
  const log = managed ? createMagpieLog() : undefined;
  if (log) setDiagnosticWriter(log.write);
  const requestedPort = globalThis.AutocompactTelegramConfig.pagePort(port);
  let deadline: NodeJS.Timeout | undefined;
  let exitAt = Infinity;
  let restarting = false;
  const service = await startService(directory, requestedPort, managed, (force, restart) => {
    if (restart) { restarting = true; return; }
    if (!force && !managed) return;
    const next = Date.now() + (force ? 1000 : 10_000);
    if (next >= exitAt) return;
    exitAt = next;
    clearTimeout(deadline);
    deadline = setTimeout(() => process.exit(0), Math.max(0, next - Date.now()));
  });
  console.log(`[advanced-provider] 服务监听 127.0.0.1:${service.port}`);
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    void service.close().catch(() => { console.error("[advanced-provider] 服务关闭失败"); process.exitCode = 1; });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  try { await service.closed; await log?.flush(); }
  finally {
    clearTimeout(deadline);
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  }
  if (restarting) {
    const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
      cwd: process.cwd(), env: process.env, windowsHide: true,
      detached: managed, stdio: managed ? "ignore" : "inherit",
    });
    if (managed) child.unref();
  }
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : "服务启动失败");
  process.exitCode = 1;
}
