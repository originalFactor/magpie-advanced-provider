import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect, type Socket } from "node:net";
import type { TestContext } from "node:test";

export async function mockHttpProxy(t: TestContext) {
  const tunnels: { target: string; auth?: string }[] = [];
  const upstreamPorts = new Set<number>();
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    tunnels.push({ target: new URL(req.url!).host, auth: req.headers["proxy-authorization"] as string | undefined });
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    const outgoing = request(req.url!, { method: req.method, headers }, incoming => {
      res.writeHead(incoming.statusCode!, incoming.headers);
      incoming.pipe(res);
    });
    outgoing.once("socket", socket => socket.once("connect", () => upstreamPorts.add(socket.localPort!)));
    outgoing.on("error", () => res.destroy());
    req.pipe(outgoing);
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  server.on("connect", (req, client, head) => {
    tunnels.push({ target: req.url!, auth: req.headers["proxy-authorization"] as string | undefined });
    const target = new URL("http://" + req.url);
    const upstream = connect(Number(target.port), target.hostname, () => {
      upstreamPorts.add(upstream.localPort!);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.once("close", () => sockets.delete(upstream));
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, tunnels, upstreamPorts };
}
