import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Duplex } from "node:stream";
import type { TLSSocket as CodexSocket } from "codexrequest-node/tls";
import type { ProxyResolver } from "./provider-proxy.ts";

// Reads one HTTP/1.1 response head from `socket`; returns the remaining bytes.
export function readHead(socket: Duplex, signal: AbortSignal): Promise<{ status: number; headers: Map<string, string>; rest: Buffer }> {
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

export async function connectUpstream(target: URL, options: {
  signal: AbortSignal; rejectUnauthorized?: boolean; useCodexTls?: boolean; alpn: string[];
  resolveProxy: ProxyResolver;
}): Promise<Socket | CodexSocket> {
  const { signal } = options;
  signal.throwIfAborted();
  const proxy = await options.resolveProxy(target);
  signal.throwIfAborted();
  const secure = target.protocol === "https:" || target.protocol === "wss:";
  const port = Number(target.port || (secure ? 443 : 80));
  const host = target.hostname.replace(/^\[|\]$/g, "");
  let socket: Socket | CodexSocket | undefined;
  const sockets: Duplex[] = [];
  const track = <T extends Duplex>(value: T) => { sockets.push(value); return value; };
  try {
    if (proxy) {
      const proxySecure = proxy.protocol === "https:";
      const proxyHost = proxy.hostname.replace(/^\[|\]$/g, "");
      const proxyOptions = { host: proxyHost, port: Number(proxy.port || (proxySecure ? 443 : 80)),
        servername: isIP(proxyHost) ? undefined : proxyHost };
      const tunnel = track(proxySecure ? tlsConnect(proxyOptions) : netConnect(proxyOptions));
      await connected(tunnel, proxySecure ? "secureConnect" : "connect", signal);
      const authority = target.hostname + ":" + port;
      const auth = proxy.username || proxy.password
        ? "Proxy-Authorization: Basic " + Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64") + "\r\n" : "";
      tunnel.write("CONNECT " + authority + " HTTP/1.1\r\nHost: " + authority + "\r\n" + auth + "\r\n");
      const reply = await readHead(tunnel, signal);
      if (reply.status !== 200) throw new Error("代理 CONNECT 失败（HTTP " + reply.status + "）");
      if (reply.rest.length) tunnel.unshift(reply.rest);
      tunnel.resume();
      socket = tunnel;
    }
    if (secure) {
      const connectTls = options.useCodexTls ? (await import("codexrequest-node/tls")).connect : tlsConnect;
      signal.throwIfAborted();
      socket = track(connectTls({ ...(socket ? { socket } : { host, port }),
        servername: isIP(host) ? undefined : host, rejectUnauthorized: options.rejectUnauthorized !== false,
        ALPNProtocols: options.alpn }));
      await connected(socket, "secureConnect", signal);
    } else if (!socket) {
      socket = track(netConnect({ host, port }));
      await connected(socket, "connect", signal);
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60000);
    return socket;
  } catch (error) {
    for (const connection of sockets) connection.destroy();
    throw error;
  }
}
