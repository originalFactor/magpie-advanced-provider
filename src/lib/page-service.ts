import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWafBrowserUserAgent } from "wafer-ts";
import "../../page/telegram-config.js";
import { balancePresets } from "./balance/registry.ts";
import { presets } from "./checkin/registry.ts";
import { ConfigurationError, createServiceState, isOverviewRange, type ServiceState } from "./service-config.ts";
import { handleServiceRequest, handleServiceWebSocket } from "./service-api.ts";
import { acceptKey, createFrameDecoder, encodeFrame, pongFrame } from "./websocket-frames.ts";
import { pageAssets as assets, serviceLockKey } from "./service-contract.ts";
import { classicScript, editorScript, type ClassicPageScript } from "./page-build.ts";
import { ensurePrivateDirectory } from "./private-files.ts";
import { PrivateWriteError, SessionLocks, writePrivateFile } from "./session-store.ts";
import { BODY_LIMIT, headersFrom } from "./session-http.ts";
import { configurations, DiscoveryError, resolveVirtualPoolAccount, type ProviderOptions } from "./provider-runtime.ts";
import { LoginError, TelegramLogins } from "./telegram/login.ts";
import { hasCheckinCredential, providerAccounts } from "./provider-config.ts";

const endpoints = /^\/api\/telegram\/(status|start|poll|password|cancel|forget)$/;
const configEndpoints: Record<string, "get" | "set" | "export" | "layout"> = {
  "/api/config/get": "get", "/api/config/set": "set", "/api/config/export": "export", "/api/config/layout": "layout",
};
const maxLoginBody = 16 * 1024;
const wsInboundHighWater = 1024 * 1024;
const wsInboundLimit = 16 * 1024 * 1024;
const wsOutboundLimit = 16 * 1024 * 1024;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}
function fail(res: ServerResponse, status: number, error = "请求无效") { json(res, status, { error }); }

async function readJson(req: IncomingMessage, res: ServerResponse, limit: number): Promise<Record<string, unknown> | undefined> {
  if (Number(req.headers["content-length"] ?? 0) > limit) { res.setHeader("Connection", "close"); fail(res, 413, "请求过大"); return; }
  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") { res.setHeader("Connection", "close"); fail(res, 415, "请提交 JSON"); return; }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { res.setHeader("Connection", "close"); fail(res, 413, "请求过大"); return; }
    chunks.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks, size).toString("utf8")); }
  catch { fail(res, 400); return; }
  if (!value || typeof value !== "object" || Array.isArray(value)) { fail(res, 400); return; }
  return value as Record<string, unknown>;
}

async function loginRequest(req: IncomingMessage, res: ServerResponse, logins: TelegramLogins, action: string) {
  const body = await readJson(req, res, maxLoginBody);
  if (!body) return;
  const count = Object.keys(body).length;
  if (action === "status" || action === "start" || action === "forget") {
    const { id, apiId, apiHash } = body;
    if (count !== 3 || typeof id !== "string" || !id || !Number.isInteger(apiId) || typeof apiHash !== "string") return fail(res, 400);
    return json(res, action === "start" ? 202 : 200, await logins[action]({ id, apiId: apiId as number, apiHash }));
  }
  const { flowId, password } = body;
  if (typeof flowId !== "string" || !flowId) return fail(res, 400);
  if (action === "password") {
    if (count !== 2 || typeof password !== "string" || !password) return fail(res, 400);
    return json(res, 200, await logins.password(flowId, password));
  }
  if (count !== 1) return fail(res, 400);
  json(res, 200, await (action === "poll" ? logins.poll(flowId) : logins.cancel(flowId)));
}

function editorOptions(options: ProviderOptions) {
  if (!options.telegramAccounts?.sessions) return options;
  const { sessions, ...telegramAccounts } = options.telegramAccounts;
  return { ...options, telegramAccounts };
}

async function configRequest(req: IncomingMessage, res: ServerResponse, state: ServiceState, action: typeof configEndpoints[string]) {
  if (req.method !== "POST") return fail(res, 405);
  const body = await readJson(req, res, BODY_LIMIT);
  if (!body) return;
  if (action === "get") {
    if (Object.keys(body).length !== 0) return fail(res, 400);
    const { options, revision } = state.current;
    const { overviewRange, ...cardLayout } = state.layout;
    return json(res, 200, { options: editorOptions(options), revision, cardLayout, overviewRange });
  }
  if (action === "layout") {
    const { kind, cards, overviewRange } = body;
    const count = Object.keys(body).length;
    try {
      if (count === 1 && isOverviewRange(overviewRange)) await state.saveLayout({ overviewRange });
      else if (count === 2 && (kind === "provider" || kind === "template") && typeof cards === "boolean") {
        await state.saveLayout({ [kind]: cards });
      } else return fail(res, 400);
    } catch { return fail(res, 500, "页面偏好保存失败"); }
    res.writeHead(204);
    return res.end();
  }
  if (action === "export") {
    if (Object.keys(body).length !== 0) return fail(res, 400);
    try { return json(res, 200, await state.exportOptions()); }
    catch { return fail(res, 500, "配置导出失败"); }
  }
  if (Object.keys(body).length !== 2 || !("options" in body) || typeof body.revision !== "string") return fail(res, 400);
  try {
    const saved = await state.save(body.options as ProviderOptions, body.revision);
    json(res, 200, { ...saved, options: editorOptions(saved.options) });
  } catch (error) {
    if (error instanceof ConfigurationError) {
      const message = error.status === 409 ? "配置已被修改，请复制草稿后刷新页面" : error.status === 422 ? "配置校验失败，请检查配置" : "私有配置保存失败";
      return fail(res, error.status, message);
    }
    fail(res, 500, "私有配置保存失败");
  }
}

async function checkinRequest(req: IncomingMessage, res: ServerResponse, state: ServiceState) {
  const body = await readJson(req, res, maxLoginBody);
  if (!body) return;
  const { revision, providerId, keyId } = body;
  if (Object.keys(body).length !== 3 || typeof revision !== "string" || typeof providerId !== "string" || !providerId.trim()
    || typeof keyId !== "string" || !keyId.trim()) return fail(res, 400);
  const current = state.current;
  if (revision !== current.revision) return fail(res, 409, "配置已被修改，请刷新页面后签到");
  const provider = configurations(current.options).find((entry) => entry.id === providerId);
  if (!provider) return fail(res, 404, "供应商不存在");
  if (provider.enabled === false || !provider.checkin) return fail(res, 422, "供应商未启用签到");
  const account = providerAccounts(provider, providerId).find((entry) => entry.keyId === keyId);
  const checkinAccount = account ?? resolveVirtualPoolAccount(provider, providerId, keyId);
  if (!checkinAccount) return fail(res, 404, "账号不存在");
  if (!hasCheckinCredential(checkinAccount.config)) return fail(res, 422, "此账号未配置签到凭据");
  try { json(res, 200, await current.runtime.checkin(providerId, keyId)); }
  catch { fail(res, 502, "签到执行失败，请检查签到代码或上游服务"); }
}

async function usageRequest(req: IncomingMessage, res: ServerResponse, state: ServiceState) {
  const body = await readJson(req, res, maxLoginBody);
  if (!body) return;
  const { revision, providerId, keyId } = body;
  if (Object.keys(body).length !== 3 || typeof revision !== "string" || typeof providerId !== "string" || !providerId.trim()
    || typeof keyId !== "string" || !keyId.trim()) return fail(res, 400);
  const current = state.current;
  if (revision !== current.revision) return fail(res, 409, "配置已被修改，请刷新页面后刷新余额");
  if (!current.runtime.hasAccount(providerId, keyId)) return fail(res, 404, "供应商或账号不存在");
  try { json(res, 200, await current.runtime.usage(providerId, keyId, true)); }
  catch { fail(res, 502, "余额查询失败，请检查上游服务"); }
}

async function modelPreviewRequest(req: IncomingMessage, res: ServerResponse, state: ServiceState) {
  const body = await readJson(req, res, maxLoginBody);
  if (!body) return;
  const { revision, providerId, force } = body;
  const keys = Object.keys(body);
  if ((keys.length !== 2 && keys.length !== 3) || keys.some((key) => !["revision", "providerId", "force"].includes(key))
    || (keys.length === 3 && !keys.includes("force"))
    || typeof revision !== "string" || typeof providerId !== "string" || !providerId.trim()
    || (force !== undefined && typeof force !== "boolean")) return fail(res, 400);
  const current = state.current;
  if (revision !== current.revision) return fail(res, 409, "配置已被修改，请刷新页面后预览模型");
  const provider = configurations(current.options).find((entry) => entry.id === providerId && entry.enabled !== false);
  if (!provider || providerId === current.options.takeoverRouting?.provider?.id) return fail(res, 404, "供应商不存在或未启用");
  try {
    const models = await current.runtime.previewModels(providerId, AbortSignal.timeout(15_000), force === true, force === true);
    return json(res, 200, { models });
  } catch (error) {
    return fail(res, 502, error instanceof DiscoveryError ? error.previewMessage : "模型获取失败，请检查上游服务或供应商配置");
  }
}

// The Vue editor bundle and classic scripts are built from src/page sources at runtime; static pages load from page/.
const classicAssets: Record<string, ClassicPageScript> = {
  "/logic.js": "logic", "/checkin-cron.js": "checkin-cron", "/service-bridge.js": "service-bridge",
};
function internalHeaders(headers: IncomingMessage["headers"]) {
  const result = new Headers();
  for (const [name, raw] of Object.entries(headers)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) for (const value of raw) result.append(name, value);
    else result.set(name, raw);
  }
  return result;
}

// Magpie 替换插件宿主（如重载插件、变更 options）时旧宿主先退出，新宿主随后才租用服务。
// 最后一个租约关闭后再等一小段时间没有新租约才停止，避免重载期间误停受管服务。
export const managedIdleGraceMs = 10_000;

interface ServerLifecycle {
  ready: boolean;
  closing: boolean;
  controllers: Set<AbortController>;
  requests: Set<Promise<void>>;
  leases: Set<ServerResponse>;
  upgrades: Set<{ destroy(): void }>;
  firstLeaseTimer?: NodeJS.Timeout;
  idleTimer?: NodeJS.Timeout;
}
const lifecycles = new WeakMap<Server, ServerLifecycle>();

function scheduleIdleStop(server: Server, lifecycle: ServerLifecycle) {
  clearTimeout(lifecycle.idleTimer);
  lifecycle.idleTimer = setTimeout(() => {
    lifecycle.idleTimer = undefined;
    if (!lifecycle.leases.size && !lifecycle.closing) server.emit("service-stop", false);
  }, managedIdleGraceMs);
  lifecycle.idleTimer.unref?.();
}

export function createPageServer(logins: TelegramLogins, state: ServiceState, serviceToken: string, managed = false): Server {
  let token: string, host: string, origin: string;
  const lifecycle: ServerLifecycle = { ready: true, closing: false, controllers: new Set(), requests: new Set(), leases: new Set(), upgrades: new Set() };
  const server = createServer((req, res) => {
    const controller = new AbortController();
    lifecycle.controllers.add(controller);
    const abort = () => { if (!res.writableFinished) controller.abort(); };
    req.once("aborted", abort);
    res.once("close", abort);
    const handling = (async () => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'self' ${origin}; style-src 'self' ${origin} 'unsafe-inline'; connect-src 'self' ${origin}; img-src 'self' data:; base-uri 'none'; form-action 'none'`);
    if (req.headers.host !== host && !(host === "127.0.0.1:80" && req.headers.host === "127.0.0.1")) return fail(res, 403, "来源无效");
    if (!lifecycle.ready || lifecycle.closing) return fail(res, 503, "服务尚未就绪");
    const rawPath = req.url ?? "/";
    const path = rawPath === "/" ? "/index.html" : rawPath;
    try {
      if (path.startsWith("/internal/")) {
        if (path === "/internal/health" && req.method === "GET") {
          const response = await handleServiceRequest(new Request(`http://127.0.0.1${path}`), state);
          res.writeHead(response.status, Object.fromEntries(response.headers));
          return res.end(Buffer.from(await response.arrayBuffer()));
        }
        if (req.headers.origin !== undefined || req.headers["x-service-token"] !== serviceToken) return fail(res, 403, "服务令牌无效");
        if (path === "/internal/stop") {
          if (req.method !== "POST") return fail(res, 405);
          json(res, 202, { accepted: true });
          setImmediate(() => server.emit("service-stop", false));
          return;
        }
        if (path === "/internal/lease") {
          if (req.method !== "GET") return fail(res, 405);
          clearTimeout(lifecycle.firstLeaseTimer);
          lifecycle.firstLeaseTimer = undefined;
          clearTimeout(lifecycle.idleTimer);
          lifecycle.idleTimer = undefined;
          lifecycle.leases.add(res);
          // A lease ends with the response/socket, not the incoming GET body.
          res.once("close", () => {
            lifecycle.leases.delete(res);
            if (managed && !lifecycle.leases.size && !lifecycle.closing) scheduleIdleStop(server, lifecycle);
          });
          lifecycle.controllers.delete(controller);
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.flushHeaders();
          return;
        }
        if (path === "/internal/restart") {
          if (req.method !== "POST") return fail(res, 405);
          if (!managed) { res.writeHead(204); return res.end(); }
          json(res, 202, { accepted: true });
          setImmediate(() => server.emit("service-stop", true));
          return;
        }
        const headers = internalHeaders(req.headers);
        const hasBody = !["GET", "HEAD"].includes(req.method ?? "GET");
        const request = new Request(`http://127.0.0.1${rawPath}`, {
          method: req.method, headers, body: hasBody ? Readable.toWeb(req) as ReadableStream<Uint8Array> : undefined,
          signal: controller.signal, ...(hasBody ? { duplex: "half" as const } : {}),
        });
        const response = await handleServiceRequest(request, state);
        const outgoing = headersFrom(response.headers);
        for (const name of ["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-authenticate", "proxy-authorization", "trailer", "te", "x-service-token", "x-service-registration", "x-advanced-provider-model"]) outgoing.delete(name);
        outgoing.set("cache-control", "no-store");
        if (response.status >= 400 && !req.complete) {
          outgoing.set("connection", "close");
          req.resume();
        }
        res.writeHead(response.status, Object.fromEntries(outgoing));
        if (!response.body) return res.end();
        try { await pipeline(Readable.fromWeb(response.body as NodeReadableStream), res, { signal: controller.signal }); }
        catch { res.destroy(); }
        return;
      }

      const endpoint = endpoints.exec(path);
      const isConfig = Object.hasOwn(configEndpoints, path);
      const isCheckin = path === "/api/checkin/run";
      const isUserAgent = path === "/api/checkin/user-agent";
      const isUsage = path === "/api/usage/refresh";
      const isModelPreview = path === "/api/provider/models";
      const isTakeoverCatalog = path === "/api/takeover/catalog";
      const isOverview = path === "/api/overview";
      const isRequests = path === "/api/requests";
      const isCapabilities = path === "/api/capabilities/get" || path === "/api/capabilities/remove";
      const isRestart = path === "/api/service/restart";
      if (endpoint || isConfig || isCheckin || isUserAgent || isUsage || isModelPreview || isTakeoverCatalog || isOverview || isRequests || isCapabilities || isRestart) {
        const sandbox = req.headers.origin === "null";
        if (!sandbox && req.headers.origin !== origin) return fail(res, 403, "来源无效");
        if (sandbox) res.setHeader("Access-Control-Allow-Origin", "null");
        if (req.method === "OPTIONS" && sandbox) {
          const headers = req.headers["access-control-request-headers"]?.toLowerCase().split(",").map((name) => name.trim());
          if (req.headers["access-control-request-method"] !== "POST" || !headers?.includes("x-page-token") || !headers.includes("content-type") || headers.some((name) => name !== "x-page-token" && name !== "content-type")) return fail(res, 403, "预检请求无效");
          res.writeHead(204, { "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type, X-Page-Token" });
          return res.end();
        }
        if (req.method !== "POST") return fail(res, 405);
        if (req.headers["x-page-token"] !== token) return fail(res, 403, "配置页已失效，请刷新页面");
        if (isConfig) return await configRequest(req, res, state, configEndpoints[path]!);
        if (isCapabilities) {
          const body = await readJson(req, res, maxLoginBody);
          if (!body) return;
          const { providerId, capabilityId } = body;
          const remove = path === "/api/capabilities/remove";
          if (typeof providerId !== "string" || Object.keys(body).length !== (remove ? 2 : 1)
            || (remove && (typeof capabilityId !== "string" || !/^[a-f0-9]{64}$/.test(capabilityId)))) return fail(res, 400);
          if (!Object.hasOwn(state.current.options.providers ?? {}, providerId)) return fail(res, 404, "请先保存供应商配置");
          const runtime = state.current.runtime;
          if (remove) await runtime.removeCapability(providerId, capabilityId as string);
          return json(res, 200, { capabilities: await runtime.capabilities(providerId) });
        }
        if (isCheckin) return await checkinRequest(req, res, state);
        if (isUserAgent) {
          const body = await readJson(req, res, maxLoginBody);
          if (!body) return;
          if (Object.keys(body).length) return fail(res, 400);
          return json(res, 200, { userAgent: createWafBrowserUserAgent() });
        }
        if (isUsage) return await usageRequest(req, res, state);
        if (isModelPreview) return await modelPreviewRequest(req, res, state);
        if (isOverview) {
          const body = await readJson(req, res, maxLoginBody);
          if (!body) return;
          if (Object.keys(body).length) return fail(res, 400);
          return json(res, 200, { accounts: await state.current.runtime.overview() });
        }
        if (isRequests) {
          const body = await readJson(req, res, maxLoginBody);
          if (!body) return;
          if (Object.keys(body).length) return fail(res, 400);
          const { options, runtime } = state.current;
          return json(res, 200, { requests: await runtime.requests?.() ?? [], retentionHours: options.requestHistoryHours ?? 1 });
        }
        if (isTakeoverCatalog) {
          const body = await readJson(req, res, maxLoginBody);
          if (!body) return;
          if (Object.keys(body).length) return fail(res, 400);
          const models = await state.current.runtime.takeoverCatalog?.() ?? {};
          return json(res, 200, { models });
        }
        if (isRestart) {
          const body = await readJson(req, res, maxLoginBody);
          if (!body) return;
          if (Object.keys(body).length) return fail(res, 400);
          json(res, 202, { accepted: true });
          setImmediate(() => server.emit("service-restart"));
          return;
        }
        return await loginRequest(req, res, logins, endpoint![1]);
      }
      if (path.includes("?")) return fail(res, 400);
      if (!Object.hasOwn(assets, path)) return fail(res, 404, "页面不存在");
      if (req.method !== "GET") return fail(res, 405);
      res.setHeader("Content-Type", `${assets[path]}; charset=utf-8`);
      if (path === "/presets.js") {
        const metadata = Array.from(presets.values(), (preset) => preset.metadata);
        const balances = Array.from(balancePresets.values(), preset => preset.metadata);
        return res.end(`globalThis.CheckinPresets = ${JSON.stringify(metadata)};\nglobalThis.BalancePresets = ${JSON.stringify(balances)};`);
      }
      if (path === "/editor/app.js") return res.end(await editorScript());
      if (Object.hasOwn(classicAssets, path)) return res.end(await classicScript(classicAssets[path]));
      const data = await readFile(new URL(`../../page${path}`, import.meta.url));
      res.end(path === "/index.html" ? data.toString().replace('name="page-token" content=""', `name="page-token" content="${token}"`) : data);
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (error instanceof LoginError) return fail(res, error.status, error.message);
      console.error(`[advanced-provider] 配置页服务异常：${error instanceof Error ? error.message : String(error)}`);
      fail(res, 500, "配置页服务异常");
    }
    })().then(() => {});
    lifecycle.requests.add(handling);
    void handling.catch(() => res.destroy()).finally(() => {
      lifecycle.requests.delete(handling);
      lifecycle.controllers.delete(controller);
      req.off("aborted", abort);
      res.off("close", abort);
    });
  });
  // Downstream Responses WebSocket: the host upgrades here, frames are
  // relayed to `handleServiceWebSocket` over an internal streaming body, and
  // responses travel back as unmasked text frames.
  server.on("upgrade", (req, socket) => {
    const reject = (status: string) => { socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    if (req.headers.host !== host) return reject("403 Forbidden");
    if (req.headers["x-service-token"] !== serviceToken) return reject("403 Forbidden");
    if (!lifecycle.ready || lifecycle.closing) return reject("503 Service Unavailable");
    let url: URL;
    try { url = new URL(req.url ?? "/", origin); } catch { return reject("404 Not Found"); }
    if (!/^\/internal\/providers\/[a-z0-9][a-z0-9_-]*\/accounts\/[a-z0-9_-]+\/v1\/responses$/.test(url.pathname)) return reject("404 Not Found");
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key) return reject("400 Bad Request");
    const controller = new AbortController();
    lifecycle.controllers.add(controller);
    // `server.closeAllConnections()` does not reach WebSocket-upgraded sockets;
    // track them so force shutdown can destroy them directly.
    lifecycle.upgrades.add(socket);
    socket.once("close", () => lifecycle.upgrades.delete(socket));
    // net.js attaches these on the upgraded socket; the Duplex type omits them.
    const streamSocket = socket as unknown as { setTimeout(ms: number): void; setNoDelay(flag: boolean): void };
    streamSocket.setTimeout(0);
    streamSocket.setNoDelay(true);
    socket.on("close", () => { controller.abort(); lifecycle.controllers.delete(controller); });
    socket.on("error", () => { controller.abort(); lifecycle.controllers.delete(controller); });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
    const write = async (text: string): Promise<void> => {
      if (socket.destroyed || socket.writableEnded) return;
      const frame = encodeFrame(text, false);
      if (socket.writableLength + frame.byteLength > wsOutboundLimit) {
        socket.destroy(new Error("WebSocket outbound buffer exceeded"));
        return;
      }
      if (socket.write(frame)) return;
      await new Promise<void>((resolve) => {
        const done = () => {
          socket.off("drain", done); socket.off("close", done); socket.off("error", done);
          resolve();
        };
        socket.once("drain", done);
        socket.once("close", done);
        socket.once("error", done);
      });
    };
    const sendClose = (code: number) => {
      if (socket.destroyed) return;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      socket.write(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
      socket.end();
    };
    const encoder = new TextEncoder();
    const decoder = createFrameDecoder();
    const frames = new ReadableStream<Uint8Array>({
      start(stream) {
        let ended = false;
        const fail = (error: unknown) => {
          if (ended) return;
          ended = true;
          try { stream.error(error); } catch {}
          socket.destroy();
          controller.abort();
        };
        socket.on("data", (chunk: Buffer) => {
          if (ended) return;
          try {
            for (const frame of decoder.push(chunk)) {
              if (frame.opcode === 0x8) {
                ended = true;
                sendClose(1000);
                try { stream.close(); } catch {}
                return;
              }
              if (frame.opcode === 0x9) { if (!socket.destroyed) socket.write(pongFrame(frame.payload, false)); continue; }
              // JSON text is single-line; a trailing newline keeps each frame a
              // separate record for the handler's line reader.
              if (frame.opcode === 0x1) {
                const bytes = encoder.encode(frame.text + "\n");
                const queued = wsInboundHighWater - (stream.desiredSize ?? wsInboundHighWater);
                if (queued + bytes.byteLength > wsInboundLimit) {
                  fail(new Error("WebSocket inbound buffer exceeded"));
                  return;
                }
                stream.enqueue(bytes);
              }
            }
            if ((stream.desiredSize ?? 1) <= 0 && !socket.destroyed) socket.pause();
          } catch (error) { fail(error); }
        });
        socket.on("close", () => {
          if (ended) return;
          ended = true;
          try { stream.close(); } catch {}
        });
        socket.on("error", () => {
          if (ended) return;
          ended = true;
          try { stream.error(new Error("WebSocket connection error")); } catch {}
        });
      },
      pull() { if (!socket.destroyed) socket.resume(); },
      cancel() { socket.end(); },
    }, new ByteLengthQueuingStrategy({ highWaterMark: wsInboundHighWater }));
    const headers = internalHeaders(req.headers);
    headers.set("x-service-registration", state.current.registrationRevision);
    // The frames stream carries the inbound text frames; the method only
    // satisfies the Request body contract (the handler reads `body`).
    const request = new Request(origin + url.pathname + url.search, {
      method: "POST", headers, body: frames, signal: controller.signal, duplex: "half",
    } as RequestInit);
    const handling = handleServiceWebSocket(request, state, write, sendClose, controller.signal)
      .catch(() => { }).finally(() => {
        lifecycle.controllers.delete(controller);
        if (!socket.destroyed) socket.end();
      });
    lifecycle.requests.add(handling);
    void handling.finally(() => lifecycle.requests.delete(handling));
  });
  server.on("listening", () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("配置页需要 TCP 端口");
    host = `127.0.0.1:${address.port}`;
    origin = `http://${host}`;
    token = randomBytes(32).toString("base64url");
  });
  lifecycles.set(server, lifecycle);
  return server;
}

export interface StartedService { port: number; close(force?: boolean): Promise<void>; closed: Promise<void> }

export async function startService(directory: string, port: number, managed = false, onStopping?: (force: boolean, restart: boolean) => void): Promise<StartedService> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError("服务端口无效");
  await ensurePrivateDirectory(directory);
  const locks = new SessionLocks(directory);
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const acquired = Promise.withResolvers<Omit<StartedService, "closed">>();
  const lockTimeout = AbortSignal.timeout(1000);
  const lockTask = locks.run(serviceLockKey, lockTimeout, async () => {
    const logins = new TelegramLogins();
    const state = await createServiceState(directory, logins);
    const serviceToken = randomBytes(32).toString("base64url");
    const server = createPageServer(logins, state, serviceToken, managed);
    const lifecycle = lifecycles.get(server)!;
    lifecycle.ready = false;
    const connectionPath = join(directory, "service.json");
    let published = false;
    let closing: Promise<void> | undefined;
    let forced = false;
    let restarting = false;
    const forceClose = () => {
      for (const controller of lifecycle.controllers) controller.abort();
      for (const upgraded of lifecycle.upgrades) upgraded.destroy();
      lifecycle.upgrades.clear();
      server.closeAllConnections();
    };
    const close = (force = false): Promise<void> => {
      const upgrade = force && !forced;
      forced ||= force;
      if (closing) {
        if (upgrade) { onStopping?.(true, restarting); forceClose(); }
        return closing;
      }
      lifecycle.closing = true;
      clearTimeout(lifecycle.firstLeaseTimer);
      clearTimeout(lifecycle.idleTimer);
      lifecycle.idleTimer = undefined;
      for (const lease of lifecycle.leases) lease.end();
      lifecycle.leases.clear();
      // Upgraded WebSocket connections are long-lived streams, not HTTP
      // responses: end them now so they cannot hold shutdown until forceClose.
      for (const upgraded of lifecycle.upgrades) upgraded.destroy();
      lifecycle.upgrades.clear();
      onStopping?.(force, restarting);
      closing = (async () => {
        const stopped = Promise.withResolvers<void>();
        server.close((error) => error ? stopped.reject(error) : stopped.resolve());
        const timeout = force ? undefined : setTimeout(forceClose, 10_000);
        if (force) forceClose();
        try {
          await Promise.all([state.close(), stopped.promise, ...lifecycle.requests]);
        } finally {
          clearTimeout(timeout);
          try {
            if (published) {
              try {
                const record = JSON.parse(await readFile(connectionPath, "utf8"));
                if (record.token === serviceToken) await rm(connectionPath, { force: true });
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              }
            }
          } finally { release(); }
        }
      })();
      return closing;
    };
    server.on("service-stop", (force = false) => { void close(force).catch(() => console.error("[advanced-provider] 服务关闭失败")); });
    server.on("service-restart", () => { restarting = true; void close(true).catch(() => console.error("[advanced-provider] 服务关闭失败")); });
    const ready = once(server, "listening");
    server.listen(port, "127.0.0.1");
    try {
      await ready;
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("服务需要 TCP 端口");
      const actualPort = address.port;
      try { await writePrivateFile(connectionPath, JSON.stringify({ port: actualPort, token: serviceToken })); }
      catch (error) { published = error instanceof PrivateWriteError && error.committed; throw error; }
      published = true;
      state.activate();
      lifecycle.ready = true;
      if (managed) lifecycle.firstLeaseTimer = setTimeout(() => { void close().catch(() => console.error("[advanced-provider] 服务关闭失败")); }, 8000);
      acquired.resolve({ port: actualPort, close });
      await held;
    } catch (error) {
      await close().catch(() => {});
      acquired.reject(error);
      throw error;
    }
  }).catch((error) => acquired.reject(error));
  try {
    const service = await acquired.promise;
    const close = service.close;
    let shutdown: Promise<void> | undefined;
    return { ...service, closed: lockTask.then(() => {}), close(force = false) {
      const stopping = close(force);
      return shutdown ??= stopping.finally(() => lockTask);
    } };
  } catch (error) {
    release();
    await lockTask.catch(() => {});
    if (error === lockTimeout.reason) {
      throw new Error("服务已在运行或正在启动，请勿重复启动；如需重启，请先运行 pnpm run service -- --stop");
    }
    throw error;
  }
}
