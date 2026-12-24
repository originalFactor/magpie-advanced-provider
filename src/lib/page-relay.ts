import { once } from "node:events";
import { createServer, request as httpRequest, type OutgoingHttpHeaders, type Server } from "node:http";
import { pageAssets } from "./service-contract.ts";

const relayIdleMs = 10 * 60 * 1000;
const maxRelays = 4;
interface RelayEntry {
  promise: Promise<Server>;
  server?: Server;
  lastActivity: number;
  active: number;
  closing: boolean;
}
const relays = new Map<number, RelayEntry>();

function closeIdleRelay(port: number, entry: RelayEntry) {
  if (entry.closing || entry.active > 0 || !entry.server) return;
  entry.closing = true;
  entry.server.close();
  entry.server.closeAllConnections?.();
  if (relays.get(port) === entry) relays.delete(port);
}

function enforceRelayLimit(incomingPort: number) {
  if (relays.size < maxRelays) return;
  for (const [port, entry] of relays) {
    if (port === incomingPort || entry.closing) continue;
    if (entry.active === 0 && entry.server) {
      closeIdleRelay(port, entry);
      return;
    }
  }
}

// Magpie allocates its page.service.option port on every host load. Keep that
// disposable page relay separate from the user's stable service pagePort.
export async function ensurePageRelay(port: number, origin: string): Promise<Server | undefined> {
  if (new URL(origin).port === String(port)) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("页面代理端口无效");
  const existing = relays.get(port);
  if (existing) {
    if (!existing.closing) {
      existing.lastActivity = Date.now();
      return existing.promise;
    }
    const previous = await existing.promise.catch(() => undefined);
    if (previous?.listening) await new Promise<void>((resolve) => previous.once("close", () => resolve()));
  }
  if (!relays.has(port)) {
    enforceRelayLimit(port);
    const entry: RelayEntry = { promise: Promise.resolve(undefined as unknown as Server), lastActivity: Date.now(), active: 0, closing: false };
    entry.promise = (async () => {
      const host = `127.0.0.1:${port}`, relayOrigin = `http://${host}`;
      const upstream = new URL(origin);
      const server = createServer((req, res) => {
        entry.lastActivity = Date.now();
        entry.active++;
        res.once("close", () => { entry.active--; entry.lastActivity = Date.now(); });
        const path = (req.url ?? "/").split("?", 1)[0];
        if (req.headers.host !== host || !(path === "/" || Object.hasOwn(pageAssets, path) || path.startsWith("/api/"))) {
          res.writeHead(403, { "cache-control": "no-store" });
          res.end();
          return;
        }
        const headers: OutgoingHttpHeaders = { ...req.headers, host: upstream.host };
        delete headers["x-service-token"];
        delete headers["x-service-registration"];
        if (headers.origin === relayOrigin) headers.origin = upstream.origin;
        const outgoing = httpRequest({ hostname: "127.0.0.1", port: upstream.port, path: req.url, method: req.method, headers }, response => {
          res.writeHead(response.statusCode!, response.headers);
          response.once("error", () => res.destroy());
          response.pipe(res);
        });
        outgoing.once("error", () => {
          if (res.headersSent) res.destroy();
          else { res.writeHead(502, { "cache-control": "no-store" }); res.end("配置服务不可用，请重新加载插件"); }
        });
        req.once("aborted", () => outgoing.destroy());
        res.once("close", () => { if (!res.writableFinished) outgoing.destroy(); });
        req.pipe(outgoing);
      });
      entry.server = server;
      const ready = once(server, "listening");
      server.listen(port, "127.0.0.1");
      await ready;
      server.unref();
      const timer = setInterval(() => {
        if (entry.active === 0 && Date.now() - entry.lastActivity >= relayIdleMs) closeIdleRelay(port, entry);
      }, 60_000);
      timer.unref?.();
      server.once("close", () => {
        clearInterval(timer);
        if (relays.get(port) === entry) relays.delete(port);
      });
      return server;
    })();
    relays.set(port, entry);
    void entry.promise.catch(() => { if (relays.get(port) === entry) relays.delete(port); });
  }
  return relays.get(port)!.promise;
}
