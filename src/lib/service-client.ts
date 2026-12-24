import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { serviceDirectory, serviceVersion, unavailableMessage, type ProviderDescriptor, type ServiceClient } from "./service-contract.ts";
import { ensurePrivateDirectory } from "./private-files.ts";
import { SessionLocks } from "./session-store.ts";
import { acceptKey, closeFrame, createFrameDecoder, encodeFrame, pongFrame, type WebSocketLike } from "./websocket-frames.ts";

interface Connection { port: number; token: string }
const pending = new Map<string, Promise<ServiceClient>>();
interface ServiceLease { promise: Promise<void>; request?: ClientRequest; response?: IncomingMessage; lost: Set<() => void> }
const leases = new Map<string, ServiceLease>();
interface ClientState { config: Connection; manifest: ServiceClient["manifest"] }
const clientStates = new Map<number, Set<WeakRef<ClientState>>>();
const leaseWatchers = new Map<number, () => void>();
const renewals = new Map<number, Promise<void>>();
const entry = fileURLToPath(new URL("../service.ts", import.meta.url));

// WMI owns the resulting process, so closing a Magpie Windows job cannot kill
// it. Keep paths in environment fields, never interpolate them into code.
const windowsLaunch = `
$ErrorActionPreference = 'Stop'
$executable = $env:ADVANCED_PROVIDER_EXEC
$entry = $env:ADVANCED_PROVIDER_ENTRY
$port = $env:ADVANCED_PROVIDER_PORT
$flags = $env:ADVANCED_PROVIDER_FLAGS
$executable = (Get-Command -Name $executable -CommandType Application -ErrorAction Stop).Source
Remove-Item Env:ADVANCED_PROVIDER_EXEC, Env:ADVANCED_PROVIDER_ENTRY, Env:ADVANCED_PROVIDER_PORT, Env:ADVANCED_PROVIDER_FLAGS
$vars = [string[]](Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value })
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0;EnvironmentVariables=$vars}
$line = '"' + $executable + '" ' + $flags + ' "' + $entry + '" --port=' + $port + ' --managed'
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$line;ProcessStartupInformation=$startup}
if ($result.ReturnValue -ne 0) { exit 1 }
`;

// node:http has no system-proxy discovery and never follows redirects.
async function localFetch(input: Request): Promise<Response> {
  const url = new URL(input.url);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password) throw new Error(unavailableMessage);
  const result = Promise.withResolvers<Response>();
  const req = httpRequest(url, { method: input.method, headers: Object.fromEntries(input.headers), signal: input.signal }, incoming => {
    const headers = new Headers();
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
    const empty = input.method === "HEAD" || [204, 205, 304].includes(incoming.statusCode!);
    if (empty) incoming.resume();
    result.resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, {
      status: incoming.statusCode, statusText: incoming.statusMessage, headers,
    }));
  });
  req.once("error", result.reject);
  if (input.body) void pipeline(Readable.fromWeb(input.body as NodeReadableStream), req).catch(result.reject);
  else req.end();
  return result.promise;
}

async function controlRequest(port: number, path: string, token?: string, method = "GET", signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(1000);
  return localFetch(new Request(`http://127.0.0.1:${port}${path}`, {
    method, headers: token ? { "x-service-token": token } : {}, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }));
}

async function ensureServiceLease(config: Connection, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const key = `${config.port}\0${config.token}`;
  const old = leases.get(key);
  if (old) return old.promise;
  const result = Promise.withResolvers<void>();
  const lease: ServiceLease = { promise: result.promise, lost: new Set() };
  leases.set(key, lease);
  const forget = () => {
    if (leases.get(key) !== lease) return;
    leases.delete(key);
    const listeners = [...lease.lost];
    lease.lost.clear();
    for (const listener of listeners) listener();
  };
  const detach = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
  const fail = (error: Error) => { detach(); forget(); result.reject(error); };
  const req = httpRequest({ hostname: "127.0.0.1", port: config.port, path: "/internal/lease", agent: false,
    headers: { "x-service-token": config.token } }, res => {
    lease.response = res;
    res.once("error", fail);
    res.once("end", forget);
    res.once("close", forget);
    detach();
    if (res.statusCode === 200) {
      req.setTimeout(0);
      res.socket?.setTimeout(0);
      res.socket?.unref();
      res.resume();
      result.resolve();
    } else {
      forget();
      res.resume();
      if (res.statusCode === 204) result.resolve();
      else result.reject(new Error("服务令牌无效或版本不匹配，请重启服务"));
    }
  });
  lease.request = req;
  const abort = () => req.destroy(new Error("高级供应商服务租约握手失败或超时"));
  const timer = setTimeout(abort, 1000);
  signal.addEventListener("abort", abort, { once: true });
  req.on("error", fail);
  req.end();
  return result.promise;
}

async function connection(): Promise<Connection | undefined> {
  let text: string;
  try { text = await readFile(resolve(serviceDirectory(), "service.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw new Error("服务连接文件读取失败"); }
  let value: Connection;
  try { value = JSON.parse(text); } catch { throw new Error("服务连接信息无效"); }
  if (!value || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || typeof value.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) throw new Error("服务连接信息无效");
  return value;
}

type Health = { state: "refused" } | { state: "starting" } | { state: "ready"; version: number };
async function health(port: number, signal: AbortSignal): Promise<Health> {
  let response: Response;
  try { response = await controlRequest(port, "/internal/health", undefined, "GET", signal); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") return { state: "refused" };
    throw new Error("服务健康检查失败或超时");
  }
  if (response.status === 503) { await response.body?.cancel(); return { state: "starting" }; }
  if (!response.ok) { await response.body?.cancel(); throw new Error("端口被其他程序占用"); }
  let identity: { service?: string; version?: number };
  try { identity = await response.json(); } catch { throw new Error("端口被其他程序占用"); }
  if (identity.service !== "advanced-provider") throw new Error("端口被其他程序占用");
  return { state: "ready", version: typeof identity.version === "number" ? identity.version : NaN };
}

function pruneClientStates(port: number) {
  const states = clientStates.get(port);
  if (!states) return undefined;
  for (const ref of [...states]) if (!ref.deref()) states.delete(ref);
  if (!states.size) { clientStates.delete(port); return undefined; }
  return states;
}

function trackClientState(port: number, state: ClientState) {
  let states = pruneClientStates(port);
  if (!states) clientStates.set(port, states = new Set());
  states.add(new WeakRef(state));
}

function watchLease(config: Connection, port: number) {
  let listener = leaseWatchers.get(port);
  if (!listener) leaseWatchers.set(port, listener = () => { void renewService(port); });
  leases.get(`${config.port}\0${config.token}`)?.lost.add(listener);
}

function renewService(port: number): Promise<void> {
  const current = renewals.get(port);
  if (current) return current;
  const task = (async () => {
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        const target = await health(port, AbortSignal.timeout(1000));
        if (target.state === "ready" && target.version === serviceVersion) {
          const config = await connection();
          if (config?.port === port) {
            await ensureServiceLease(config, AbortSignal.timeout(1000));
            const response = await controlRequest(port, "/internal/manifest", config.token, "GET");
            if (response.ok) {
              const manifest = await response.json() as ServiceClient["manifest"];
              if (typeof manifest?.registrationRevision === "string" && Array.isArray(manifest.slots)) {
                for (const ref of [...(pruneClientStates(port) ?? [])]) {
                  const state = ref.deref();
                  if (state) { state.config = config; state.manifest = manifest; }
                }
                watchLease(config, port);
                return;
              }
            } else await response.body?.cancel();
          } else if (config) return;
        }
      } catch { /* 服务正在重启，继续等待新实例 */ }
      if (Date.now() >= deadline) return;
      await delay(100, undefined, { ref: false });
    }
  })().finally(() => { if (renewals.get(port) === task) renewals.delete(port); });
  renewals.set(port, task);
  return task;
}

async function connectExisting(config: Connection, signal: AbortSignal): Promise<ServiceClient> {
  await ensureServiceLease(config, signal);
  const response = await controlRequest(config.port, "/internal/manifest", config.token, "GET", signal);
  if (!response.ok) { await response.body?.cancel(); throw new Error("服务令牌无效或版本不匹配，请重启服务"); }
  const manifest = await response.json() as ServiceClient["manifest"];
  if (typeof manifest.registrationRevision !== "string" || !Array.isArray(manifest.slots)) throw new Error("服务清单无效");
  const state: ClientState = { config, manifest };
  trackClientState(config.port, state);
  watchLease(config, config.port);
  const origin = `http://127.0.0.1:${config.port}`;
  return {
    origin,
    get manifest() { return state.manifest; },
    async request(input: Request) {
      if (new URL(input.url).origin !== origin) throw new Error(unavailableMessage);
      const headers = new Headers(input.headers);
      headers.set("x-service-token", state.config.token);
      headers.set("x-service-registration", state.manifest.registrationRevision);
      try { return await localFetch(new Request(input, { headers })); }
      catch { throw new Error(unavailableMessage); }
    },
    connectWebSocket(url: string, headers: Headers, signal?: AbortSignal): Promise<WebSocketLike> {
      const target = new URL(url);
      if (target.origin !== origin || !/^\/internal\/providers\/[a-z0-9][a-z0-9_-]*\/accounts\/[a-z0-9_-]+\/v1\/responses$/.test(target.pathname)) {
        return Promise.reject(new Error(unavailableMessage));
      }
      const { promise, resolve, reject } = Promise.withResolvers<WebSocketLike>();
      const key = randomBytes(16).toString("base64");
      const request = httpRequest(target, {
        method: "GET", agent: false,
        headers: { ...Object.fromEntries(headers), Connection: "Upgrade", Upgrade: "websocket",
          "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13", "x-service-token": state.config.token },
        signal,
      });
      let settled = false;
      const fail = (error: Error) => { if (settled) return; settled = true; reject(error); };
      request.once("upgrade", (response, socket, head) => {
        if (response.statusCode !== 101 || response.headers["sec-websocket-accept"] !== acceptKey(key)) {
          socket.destroy();
          fail(new Error(unavailableMessage));
          return;
        }
        settled = true;
        // node:http emits `upgrade` whenever the server answers 101, even for a
        // mismatched accept key; `settled` keeps late errors from rejecting.
        const listeners = new Map<string, Set<(event: unknown) => void>>();
        const emit = (type: string, event: unknown) => { for (const listener of [...(listeners.get(type) ?? [])]) listener(event); };
        const decoder = createFrameDecoder();
        const receive = (chunk: Uint8Array) => {
          for (const frame of decoder.push(chunk)) {
            if (frame.opcode === 0x1) emit("message", { data: frame.text });
            else if (frame.opcode === 0x8) {
              if (!socket.destroyed && !socket.writableEnded) socket.end(Buffer.from(closeFrame(1000, "", true)));
              emit("close", { code: 1000 });
            } else if (frame.opcode === 0x9 && !socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(pongFrame(frame.payload, true)));
          }
        };
        socket.on("data", receive);
        if (head.length) queueMicrotask(() => receive(head));
        socket.on("error", (error) => emit("error", { error }));
        socket.once("close", () => emit("close", { code: 1000 }));
        resolve({
          send(data: string) { if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(encodeFrame(data, true))); },
          close(code = 1000, reason = "") {
            if (socket.destroyed || socket.writableEnded) return;
            socket.end(Buffer.from(closeFrame(code, reason, true)));
          },
          addEventListener(type, listener) {
            const set = listeners.get(type) ?? new Set();
            set.add(listener as (event: unknown) => void);
            listeners.set(type, set);
          },
          removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener as (event: unknown) => void);
          },
        });
      });
      request.once("response", (response) => { response.resume(); fail(new Error(unavailableMessage)); });
      request.once("error", () => fail(new Error(unavailableMessage)));
      request.end();
      return promise;
    },
  };
}

export async function connectService(port: number): Promise<ServiceClient> {
  const key = `${serviceDirectory()}\0${port}`;
  const old = pending.get(key);
  if (old) return old;
  const operation = (async () => {
    const signal = AbortSignal.timeout(18_000);
    await ensurePrivateDirectory(serviceDirectory());
    const locks = new SessionLocks(serviceDirectory());
    return locks.run("provider-startup", signal, async () => {
      let started = false, spawnError = false;
      const launch = () => {
        started = true;
        const env = { ...process.env };
        for (const name of Object.keys(env)) if (/^MAGPIE_/i.test(name) || /^(?:NODE_CHANNEL_FD|NODE_CHANNEL_SERIALIZATION_MODE|BUN_INTERNAL_IPC_FD|VSCODE_IPC_HOOK)$/i.test(name)) delete env[name];
        // Magpie loads the plugin in a Bun host, where process.execPath is bun.
        // Everywhere else (node --test, plain Node) run the service with this
        // runtime, passing the flag Node 22.13 still needs for TypeScript entries.
        const executable = process.execPath;
        const flags = globalThis.Bun ? [] : ["--experimental-strip-types"];
        const windows = process.platform === "win32";
        const child = spawn(windows ? "powershell.exe" : executable,
          windows ? ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsLaunch, "utf16le").toString("base64")]
            : [...flags, entry, `--port=${port}`, "--managed"], {
            detached: !windows, windowsHide: true, stdio: "ignore",
            env: windows ? { ...env, ADVANCED_PROVIDER_EXEC: executable, ADVANCED_PROVIDER_ENTRY: entry, ADVANCED_PROVIDER_PORT: String(port),
              ADVANCED_PROVIDER_FLAGS: flags.join(" ") } : env,
          });
        child.on("error", () => { spawnError = true; });
        child.on("exit", code => { if (code !== 0) spawnError = true; });
        child.unref();
      };
      let versionRestart = false;
      for (;;) {
        signal.throwIfAborted();
        if (spawnError) throw new Error("高级供应商服务启动失败，请手动运行 npm run service 检查配置和端口");
        const target = await health(port, signal);
        const config = await connection();
        if (config && config.port !== port && (await health(config.port, signal)).state !== "refused") throw new Error("服务已在其他端口运行，请统一 pagePort");
        if (target.state === "ready" && config?.port === port) {
          // 宿主重载（如切换配置页、修改插件 options）沿用已在运行的受管服务；
          // 只有正在运行的服务与当前插件版本不匹配时才尝试重启替换。
          if (target.version === serviceVersion) return connectExisting(config, signal);
          if (versionRestart) throw new Error("高级供应商服务版本不匹配，请重启服务");
          versionRestart = true;
          const response = await controlRequest(port, "/internal/restart", config.token, "POST", signal);
          const status = response.status;
          await response.body?.cancel();
          // 204 表示独立（非受管）服务拒绝被替换，只能由用户手动重启。
          if (status === 204) throw new Error("高级供应商服务版本不匹配，请重启服务");
          if (status !== 202) throw new Error("高级供应商服务重启失败，请手动停止服务后重新加载插件");
          // Acknowledgement precedes shutdown. The SQLite lock is released only
          // after retirement, or by the OS when the entry's hard deadline fires.
          await locks.run("provider-service", signal, () => {});
          continue;
        }
        if (target.state === "refused" && !started) {
          if (config) {
            await locks.run("provider-service", signal, () => {});
            // Closing can outlive the listener; never race its lock or reuse a
            // stale token. Recheck both identity and publication at the barrier.
            if ((await health(port, signal)).state !== "refused") continue;
            const published = await connection();
            if (published && published.port !== port && (await health(published.port, signal)).state !== "refused") throw new Error("服务已在其他端口运行，请统一 pagePort");
          }
          launch();
        }
        await delay(100, undefined, { signal });
      }
    });
  })();
  pending.set(key, operation);
  try { return await operation; } finally { if (pending.get(key) === operation) pending.delete(key); }
}
