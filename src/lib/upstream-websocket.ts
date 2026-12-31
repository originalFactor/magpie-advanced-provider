// Upstream Responses WebSocket transport for `POST …/responses`. Each
// request sends one `response.create` frame and reads events until a terminal
// one. Connections are pooled per credential/session lane so follow-up turns
// reuse the connection that holds the upstream's connection-local state.
//
// Failure contract with the caller (session-transport + upstream-fallback):
// - `WebSocketUnavailableError`: nothing reached the upstream model (handshake,
//   proxy, TLS, or the socket closed before the first event). The caller sends
//   the same request over HTTP.
// - An `error` event before any response event becomes a non-2xx Response, so
//   upstream-fallback applies its usual in-place retry and key rotation.
// - A disconnect after the first event is an ordinary transport error.
import { createHash, randomBytes } from "node:crypto";
import { isIP, connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import type { TLSSocket as CodexSocket } from "codexrequest-node/tls";
import { connect as tlsConnect } from "node:tls";
import type { UpstreamInit } from "./upstream-fallback.ts";
import { failureTrace } from "./failure-trace.ts";
import { unsupportedCapability, type ProviderCapabilities } from "./provider-capabilities.ts";
import { acceptKey, closeFrame, createFrameDecoder, encodeFrame, pongFrame } from "./websocket-frames.ts";

const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled"]);
const HANDSHAKE_TIMEOUT_MS = 30_000;
const IDLE_MS = 5 * 60_000;
// Upstreams cap a WebSocket connection at 60 minutes.
const MAX_AGE_MS = 55 * 60_000;
const COOLDOWN_MS = 60_000;
const MAX_IDLE_PER_LANE = 2;
const MAX_IDLE_CONNECTIONS = 16;
const MAX_COOLDOWN_ENTRIES = 512;
const STREAM_HIGH_WATER_BYTES = 256 * 1024;
const STREAM_LOW_WATER_BYTES = 64 * 1024;
const STREAM_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
// Handshake headers that select a distinct upstream identity or session. Other
// per-request headers do not prevent reuse of a pooled connection.
const LANE_HEADERS = ["authorization", "api-key", "x-api-key", "openai-organization", "openai-project", "openai-beta",
  "chatgpt-account-id", "session-id", "session_id", "thread-id"];
const DROPPED_HEADERS = ["content-type", "accept", "content-length"];

export class WebSocketUnavailableError extends Error {
  // Set while a lane is cooling down after a handshake failure: the caller
  // uses HTTP without recording another failure.
  readonly silent: boolean;
  readonly status?: number;
  constructor(message: string, options: { cause?: unknown; silent?: boolean; status?: number } = {}) {
    super(message, { cause: options.cause });
    this.name = "WebSocketUnavailableError";
    this.silent = options.silent === true;
    this.status = options.status;
  }
}

export interface Connection {
  readonly open: boolean;
  readonly createdAt: number;
  listener?: { message(text: string): void; closed(): void };
  pause(): void;
  resume(): void;
  send(text: string): boolean;
  close(code?: number): void;
}

export interface SocketOptions { signal?: AbortSignal; rejectUnauthorized?: boolean; useCodexTls?: boolean; timeoutMs: number }

export interface UpstreamWebSocketDependencies {
  useCodexTls?: boolean;
  capabilities?: ProviderCapabilities;
  openSocket?: (url: string, headers: Headers, options: SocketOptions) => Promise<Connection>;
  handshakeTimeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface UpstreamWebSocket {
  fetch(url: string | URL, init: UpstreamInit): Promise<Response>;
  close(): Promise<void>;
}

function envValue(env: Record<string, string | undefined>, name: string) {
  return env[name] ?? env[name.toLowerCase()];
}

// Matches Bun's fetch: HTTPS_PROXY for TLS targets, HTTP_PROXY otherwise, with
// NO_PROXY host suffixes ("*" disables proxying).
export function proxyFor(target: URL, env: Record<string, string | undefined>): URL | undefined {
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const raw = secure ? envValue(env, "HTTPS_PROXY") ?? envValue(env, "HTTP_PROXY") : envValue(env, "HTTP_PROXY");
  if (!raw) return undefined;
  const port = target.port || (secure ? "443" : "80");
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  for (const entry of (envValue(env, "NO_PROXY") ?? "").split(/[\s,]+/).filter(Boolean)) {
    if (entry === "*") return undefined;
    const [name, entryPort] = entry.toLowerCase().replace(/^\*?\./, ".").split(/:(?=\d+$)/);
    if (entryPort && entryPort !== port) continue;
    const bare = name.replace(/^\./, "");
    if (host === bare || host.endsWith("." + bare)) return undefined;
  }
  const proxy = new URL(raw.includes("://") ? raw : "http://" + raw);
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") throw new WebSocketUnavailableError(`WebSocket 不支持 ${proxy.protocol} 代理`);
  return proxy;
}

// Reads one HTTP/1.1 response head from `socket`; returns the remaining bytes.
function readHead(socket: Duplex, signal: AbortSignal): Promise<{ status: number; headers: Map<string, string>; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const delimiter = [13, 10, 13, 10];
    let matched = 0, total = 0, end = -1;
    const done = () => { socket.off("data", onData); socket.off("error", onError); socket.off("close", onClose); signal.removeEventListener("abort", onAbort); };
    const onData = (chunk: Buffer) => {
      const start = total;
      total += chunk.length;
      if (total > 64 * 1024) { done(); reject(new Error("handshake response head too large")); return; }
      for (let i = 0; i < chunk.length && end < 0; i++) {
        const byte = chunk[i];
        if (byte === delimiter[matched]) {
          matched++;
          if (matched === delimiter.length) end = start + i - (delimiter.length - 1);
        } else matched = byte === delimiter[0] ? 1 : 0;
      }
      chunks.push(chunk);
      if (end < 0) return;
      done();
      socket.pause();
      const buffer = Buffer.concat(chunks, total);
      const [statusLine, ...lines] = buffer.subarray(0, end).toString("latin1").split("\r\n");
      const headers = new Map<string, string>();
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
      }
      resolve({ status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1] ?? 0), headers, rest: buffer.subarray(end + delimiter.length) });
    };
    const onError = (error: Error) => { done(); reject(error); };
    const onClose = () => { done(); reject(new Error("connection closed during handshake")); };
    const onAbort = () => { done(); reject(signal.reason); };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function connected(socket: Duplex, event: "connect" | "secureConnect", signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = () => { socket.off(event, onConnect); socket.off("error", onError); signal.removeEventListener("abort", onAbort); };
    const onConnect = () => { done(); resolve(); };
    const onError = (error: Error) => { done(); reject(error); };
    const onAbort = () => { done(); reject(signal.reason); };
    socket.once(event, onConnect);
    socket.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// RFC 6455 client over node:net/node:tls with an optional HTTP CONNECT proxy.
// The handshake carries the account credential; follows up to 10 301/302/307/308
// redirects and drops credentials when the origin changes.
export async function openRawSocket(url: string, headers: Headers, options: SocketOptions,
  env: Record<string, string | undefined> = process.env, redirects = 0): Promise<Connection> {
  const target = new URL(url);
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const port = Number(target.port || (secure ? 443 : 80));
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const proxy = proxyFor(target, env);
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const sockets: Duplex[] = [];
  const track = <T extends Duplex>(socket: T) => { sockets.push(socket); return socket; };
  try {
    const connectTls = options.useCodexTls ? (await import("codexrequest-node/tls")).connect : tlsConnect;
    signal.throwIfAborted();
    let socket: Socket | CodexSocket;
    const tlsOptions = { servername: isIP(host) ? undefined : host, rejectUnauthorized: options.rejectUnauthorized !== false,
      ALPNProtocols: options.useCodexTls ? [] : ["http/1.1"] };
    if (proxy) {
      const proxySecure = proxy.protocol === "https:";
      const proxyPort = Number(proxy.port || (proxySecure ? 443 : 80));
      const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
      const tunnel = track(proxySecure
        ? tlsConnect({ host: proxyHost, port: proxyPort, servername: isIP(proxyHost) ? undefined : proxyHost })
        : netConnect({ host: proxyHost, port: proxyPort }));
      await connected(tunnel, proxySecure ? "secureConnect" : "connect", signal);
      const authority = `${target.hostname}:${port}`;
      const auth = proxy.username || proxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")}\r\n` : "";
      tunnel.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
      const reply = await readHead(tunnel, signal);
      if (reply.status !== 200) throw new Error(`proxy CONNECT returned ${reply.status}`);
      tunnel.resume();
      socket = tunnel;
      if (secure) {
        socket = track(connectTls({ socket: tunnel, ...tlsOptions }));
        await connected(socket, "secureConnect", signal);
      }
    } else if (secure) {
      socket = track(connectTls({ host, port, ...tlsOptions }));
      await connected(socket, "secureConnect", signal);
    } else {
      socket = track(netConnect({ host, port }));
      await connected(socket, "connect", signal);
    }
    const key = randomBytes(16).toString("base64");
    let head = `GET ${target.pathname}${target.search} HTTP/1.1\r\nHost: ${target.host}\r\n`;
    for (const [name, value] of headers) {
      if (!DROPPED_HEADERS.includes(name) && !/[\r\n]/.test(value)) head += `${name}: ${value}\r\n`;
    }
    head += `Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    socket.write(head);
    const reply = await readHead(socket, signal);
    const location = reply.headers.get("location");
    if ([301, 302, 307, 308].includes(reply.status) && location) {
      for (const item of sockets) item.destroy();
      if (redirects >= 10) throw new Error("too many WebSocket redirects");
      const redirected = new URL(location, target);
      if (!["http:", "https:", "ws:", "wss:"].includes(redirected.protocol)) throw new Error(`unsupported WebSocket redirect protocol ${redirected.protocol}`);
      const nextHeaders = new Headers(headers);
      if (redirected.host !== target.host || redirected.protocol !== target.protocol) {
        for (const name of ["authorization", "api-key", "x-api-key"]) nextHeaders.delete(name);
      }
      return await openRawSocket(redirected.toString(), nextHeaders, options, env, redirects + 1);
    }
    if (reply.status !== 101 || reply.headers.get("sec-websocket-accept") !== acceptKey(key)) {
      throw new WebSocketUnavailableError(`unexpected handshake response ${reply.status}`, { status: reply.status });
    }
    return wrapSocket(socket, reply.rest);
  } catch (error) {
    for (const item of sockets) item.destroy();
    if (options.signal?.aborted) throw options.signal.reason;
    if (error instanceof WebSocketUnavailableError) throw error;
    const detail = timeout.aborted ? `timed out after ${options.timeoutMs}ms` : error instanceof Error ? error.message : String(error);
    throw new WebSocketUnavailableError(`WebSocket handshake failed: ${detail}`, { cause: error });
  }
}

function wrapSocket(socket: Socket | CodexSocket, initial: Buffer): Connection {
  const decoder = createFrameDecoder();
  let open = true;
  let paused = false;
  const pending: ReturnType<ReturnType<typeof createFrameDecoder>["push"]> = [];
  const write = (bytes: Uint8Array) => { if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(bytes)); };
  const closed = () => {
    if (!open) return;
    open = false;
    pending.length = 0;
    socket.destroy();
    connection.listener?.closed();
  };
  const drain = (force = false) => {
    while ((!paused || force) && open && pending.length) {
      if (!connection.listener) {
        pending.length = 0;
        return;
      }
      const frame = pending.shift()!;
      connection.listener.message(frame.text);
    }
  };
  const receive = (chunk: Uint8Array) => {
    let frames: ReturnType<ReturnType<typeof createFrameDecoder>["push"]>;
    try { frames = decoder.push(chunk); } catch { closed(); return; }
    let closing = false;
    for (const frame of frames) {
      if (frame.opcode === 0x1) pending.push(frame);
      else if (frame.opcode === 0x9) write(pongFrame(frame.payload, true));
      else if (frame.opcode === 0x8) { closing = true; break; }
    }
    drain(closing);
    if (closing) {
      if (!socket.writableEnded) socket.end(Buffer.from(closeFrame(1000, "", true)));
      closed();
    }
  };
  socket.setNoDelay(true);
  socket.setTimeout(0);
  socket.on("data", receive);
  socket.on("error", closed);
  socket.once("close", closed);
  const connection: Connection = {
    get open() { return open && !socket.destroyed && !socket.writableEnded; },
    createdAt: Date.now(),
    pause() {
      if (!open || paused) return;
      paused = true;
      socket.pause();
    },
    resume() {
      if (!open || !paused) return;
      paused = false;
      socket.resume();
      drain();
    },
    send(text) {
      if (!connection.open) return false;
      socket.write(Buffer.from(encodeFrame(text, true)));
      return true;
    },
    close(code = 1000) {
      if (!open) return;
      open = false;
      pending.length = 0;
      const listener = connection.listener;
      connection.listener = undefined;
      listener?.closed();
      // The close frame is flushed before the socket goes away; there is no
      // need to wait for the peer's echo.
      if (!socket.destroyed && !socket.writableEnded) socket.end(Buffer.from(closeFrame(code, "", true)), () => socket.destroy());
      else socket.destroy();
    },
  };
  if (initial.length) queueMicrotask(() => receive(initial));
  socket.resume();
  return connection;
}
const ERROR_STATUS: Record<string, number> = {
  rate_limit_exceeded: 429, rate_limit_error: 429, insufficient_quota: 429, too_many_requests: 429,
  server_error: 500, api_error: 500, internal_error: 500, overloaded: 503, overloaded_error: 503, service_unavailable: 503,
  timeout: 504, invalid_api_key: 401, authentication_error: 401, permission_error: 403, permission_denied: 403,
  invalid_request_error: 400, not_found_error: 404,
};

// An `error` event becomes the HTTP response the same failure would produce:
// upstreams put the HTTP status on the event when they know it, otherwise the
// error code/type selects it.
function errorResponse(event: Record<string, unknown>) {
  const error = (event.error && typeof event.error === "object" ? event.error : event) as Record<string, unknown>;
  const declared = typeof event.status === "number" ? event.status : typeof event.status_code === "number" ? event.status_code : undefined;
  const status = declared && declared >= 400 && declared <= 599 ? declared
    : ERROR_STATUS[String(error.code)] ?? ERROR_STATUS[String(error.type)] ?? 500;
  const headers = new Headers({ "content-type": "application/json" });
  const eventHeaders = event.headers && typeof event.headers === "object" ? event.headers as Record<string, unknown> : {};
  for (const [name, value] of Object.entries(eventHeaders)) {
    if (/^(retry-after|retry-after-ms|x-request-id)$/i.test(name) && (typeof value === "string" || typeof value === "number")) headers.set(name, String(value));
  }
  return new Response(JSON.stringify({ error }), { status, headers });
}

function errorCode(event: Record<string, unknown>) {
  const error = event.error && typeof event.error === "object" ? event.error as Record<string, unknown> : event;
  return typeof error.code === "string" ? error.code : undefined;
}

type Exchange = Response | "stale";

// Sends one `response.create` and settles with the first meaningful result:
// "stale" when the socket closed before any event (nothing ran upstream).
function exchange(connection: Connection, frame: string, stream: boolean, signal: AbortSignal | undefined,
  release: (connection: Connection) => void): Promise<Exchange> {
  return new Promise<Exchange>((resolve, reject) => {
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let started = false, finished = false, ending = false, streamClosed = false;
    const queuedBytes = () => STREAM_LOW_WATER_BYTES - (controller?.desiredSize ?? STREAM_LOW_WATER_BYTES);
    const closeIfDrained = () => {
      if (!ending || streamClosed || !controller) return;
      if (queuedBytes() > 0) return;
      streamClosed = true;
      try { controller.close(); } catch {}
    };
    const finish = (reuse: boolean) => {
      if (finished) return;
      finished = true;
      connection.listener = undefined;
      signal?.removeEventListener("abort", onAbort);
      if (reuse) release(connection); else connection.close();
      closeIfDrained();
    };
    const fail = (error: unknown) => {
      if (controller) { try { controller.error(error); } catch {} }
      else reject(error);
    };
    const onAbort = () => {
      if (finished) return;
      finish(false);
      fail(signal!.reason);
    };
    const pushChunk = (chunk: Uint8Array) => {
      if (finished || streamClosed || ending || !controller || controller.desiredSize === null) return;
      if (queuedBytes() + chunk.byteLength > STREAM_MAX_BUFFER_BYTES) {
        finish(false);
        fail(new Error("WebSocket stream buffer exceeds the size limit"));
        return;
      }
      try { controller.enqueue(chunk); } catch { streamClosed = true; return; }
      if (queuedBytes() >= STREAM_HIGH_WATER_BYTES) connection.pause();
    };
    const endStream = (reuse: boolean) => {
      if (ending || finished) return;
      ending = true;
      finish(reuse);
    };
    connection.listener = {
      message(text) {
        if (finished) return;
        if (text === "[DONE]") {
          if (controller) endStream(true);
          return;
        }
        let event: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(text);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
          event = parsed as Record<string, unknown>;
        } catch { return; }
        const type = typeof event.type === "string" ? event.type : undefined;
        if (!started) {
          started = true;
          if (type === "error") {
            // The connection reached its lifetime cap: a fresh one can retry.
            if (errorCode(event) === "websocket_connection_limit_reached") { finish(false); resolve("stale"); return; }
            finish(true);
            resolve(errorResponse(event));
            return;
          }
          if (stream) {
            ending = false;
            const body = new ReadableStream<Uint8Array>({
              start(sink) { controller = sink; },
              pull() {
                if (streamClosed) return;
                if (queuedBytes() <= STREAM_LOW_WATER_BYTES) connection.resume();
                closeIfDrained();
              },
              cancel() {
                streamClosed = true;
                if (!finished) finish(false);
              },
            }, new ByteLengthQueuingStrategy({ highWaterMark: STREAM_LOW_WATER_BYTES }));
            resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } }));
          }
        }
        const terminal = type !== undefined && (TERMINAL.has(type) || type === "error");
        if (controller) {
          pushChunk(encoder.encode(`${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(event)}\n\n`));
          if (terminal) endStream(true);
          return;
        }
        if (type === "error") { finish(true); resolve(errorResponse(event)); }
        else if (terminal) {
          finish(true);
          resolve(Response.json(event.response && typeof event.response === "object" ? event.response : {}, { status: 200 }));
        }
      },
      closed() {
        if (finished) return;
        finished = true;
        connection.listener = undefined;
        signal?.removeEventListener("abort", onAbort);
        if (!started) resolve("stale");
        else fail(new Error("WebSocket closed before a terminal event"));
      },
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!connection.send(frame)) connection.listener.closed();
  });
}

export function createUpstreamWebSocket(deps: UpstreamWebSocketDependencies = {}): UpstreamWebSocket {
  const env = deps.env ?? process.env;
  const openSocket = deps.openSocket ?? ((url, headers, options) => openRawSocket(url, headers, options, env));
  const timeoutMs = deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const idle = new Map<string, { connection: Connection; timer: ReturnType<typeof setTimeout>; since: number }[]>();
  const live = new Set<Connection>();
  const cooldown = new Map<string, number>();
  let idleCount = 0;
  let closed = false;

  function removeIdle(lane: string, entries: { connection: Connection; timer: ReturnType<typeof setTimeout>; since: number }[], index: number) {
    const [entry] = entries.splice(index, 1);
    if (!entry) return;
    clearTimeout(entry.timer);
    idleCount--;
    if (!entries.length && idle.get(lane) === entries) idle.delete(lane);
    live.delete(entry.connection);
    entry.connection.close();
  }

  function enforceIdleLimits() {
    for (;;) {
      for (const [lane, entries] of idle) {
        while (entries.length > MAX_IDLE_PER_LANE) {
          // Entries are appended in release order, so index 0 is the oldest.
          removeIdle(lane, entries, 0);
        }
      }
      if (idleCount <= MAX_IDLE_CONNECTIONS) return;
      let oldestLane: string | undefined, oldestIndex = -1, oldestSince = Infinity;
      for (const [lane, entries] of idle) {
        for (let index = 0; index < entries.length; index++) {
          if (entries[index]!.since < oldestSince) {
            oldestSince = entries[index]!.since;
            oldestLane = lane;
            oldestIndex = index;
          }
        }
      }
      if (oldestLane === undefined) return;
      removeIdle(oldestLane, idle.get(oldestLane)!, oldestIndex);
    }
  }

  function take(lane: string) {
    const entries = idle.get(lane);
    while (entries?.length) {
      const { connection, timer } = entries.pop()!;
      clearTimeout(timer);
      idleCount--;
      if (!entries.length) idle.delete(lane);
      if (connection.open && Date.now() - connection.createdAt < MAX_AGE_MS) {
        return connection;
      }
      live.delete(connection);
      connection.close();
    }
    idle.delete(lane);
    return undefined;
  }

  function release(lane: string, connection: Connection) {
    if (closed || !connection.open || Date.now() - connection.createdAt >= MAX_AGE_MS) {
      live.delete(connection);
      connection.close();
      return;
    }
    const entries = idle.get(lane) ?? [];
    const entry: { connection: Connection; timer: ReturnType<typeof setTimeout>; since: number } = {
      connection, since: Date.now(), timer: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    entry.timer = setTimeout(() => {
      const index = entries.indexOf(entry);
      if (index >= 0) { entries.splice(index, 1); idleCount--; }
      if (!entries.length && idle.get(lane) === entries) idle.delete(lane);
      live.delete(connection);
      connection.close();
    }, IDLE_MS);
    entry.timer.unref?.();
    entries.push(entry);
    idle.set(lane, entries);
    idleCount++;
    enforceIdleLimits();
  }

  function coolDown(key: string, until: number) {
    if (cooldown.size >= MAX_COOLDOWN_ENTRIES) {
      const now = Date.now();
      for (const [existing, expiry] of cooldown) if (expiry <= now) cooldown.delete(existing);
      while (cooldown.size >= MAX_COOLDOWN_ENTRIES) {
        const oldest = cooldown.keys().next().value;
        if (oldest === undefined) break;
        cooldown.delete(oldest);
      }
    }
    cooldown.set(key, until);
  }

  return {
    async fetch(url, init) {
      if (closed) throw new WebSocketUnavailableError("Upstream WebSocket is closed", { silent: true });
      if (typeof init.body !== "string") throw new WebSocketUnavailableError("WebSocket transport requires a JSON body", { silent: true });
      const target = new URL(String(url));
      // Handshake headers carry the credential applied by upstream-fallback.
      const headers = new Headers(init.headers);
      const capability = deps.capabilities?.scope("websocket", target, headers);
      if (capability && await deps.capabilities!.isUnsupported(capability))
        throw new WebSocketUnavailableError("上游已标记为不支持 WebSocket", { silent: true });
      const lane = JSON.stringify([target.href, ...LANE_HEADERS.map((name) => headers.get(name))]);
      const laneKey = createHash("sha256").update(lane).digest("hex");
      const until = cooldown.get(laneKey);
      if (until !== undefined) {
        if (until > Date.now()) throw new WebSocketUnavailableError("WebSocket handshake recently failed", { silent: true });
        cooldown.delete(laneKey);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(init.body);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        body = parsed as Record<string, unknown>;
      } catch { throw new WebSocketUnavailableError("WebSocket transport requires a JSON body", { silent: true }); }
      const { stream, type: _type, ...rest } = body;
      const frame = JSON.stringify({ type: "response.create", ...rest });
      const trace = failureTrace.getStore();
      if (trace) {
        const handshake = new Headers(headers);
        for (const name of DROPPED_HEADERS) handshake.delete(name);
        trace.attempt(target.href, { headers: handshake, body: frame });
      }
      const signal = init.signal ?? undefined;
      for (;;) {
        const reused = take(laneKey);
        let connection = reused;
        if (!connection) {
          try {
            connection = await openSocket(target.href, headers, { signal, rejectUnauthorized: init.tls?.rejectUnauthorized,
              useCodexTls: deps.useCodexTls, timeoutMs });
          } catch (error) {
            if (error instanceof WebSocketUnavailableError && !signal?.aborted) {
              if (capability && unsupportedCapability("websocket", error)) await deps.capabilities!.markUnsupported(capability);
              else coolDown(laneKey, Date.now() + COOLDOWN_MS);
            }
            throw error;
          }
          cooldown.delete(laneKey);
          if (closed) { connection.close(); throw new WebSocketUnavailableError("Upstream WebSocket is closed", { silent: true }); }
          live.add(connection);
        }
        const result = await exchange(connection, frame, stream === true, signal, (item) => release(laneKey, item));
        if (result !== "stale") return result;
        live.delete(connection);
        connection.close();
        // A pooled connection can close while idle; retry once on a fresh one.
        if (!reused) {
          if (!closed && !signal?.aborted) {
            if (capability) await deps.capabilities!.markUnsupported(capability);
            else coolDown(laneKey, Date.now() + COOLDOWN_MS);
          }
          throw new WebSocketUnavailableError("WebSocket closed before the first event");
        }
      }
    },
    async close() {
      closed = true;
      for (const entries of idle.values()) for (const { timer } of entries) clearTimeout(timer);
      idle.clear();
      idleCount = 0;
      for (const connection of live) connection.close();
      live.clear();
      cooldown.clear();
    },
  };
}
