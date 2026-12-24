import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request, type ClientRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { managedIdleGraceMs, startService, type StartedService } from "../lib/page-service.ts";
import { ensurePrivateDirectory } from "../lib/private-files.ts";
import { serviceVersion } from "../lib/service-contract.ts";
import { writePrivateFile } from "../lib/session-store.ts";

interface Lease { request: ClientRequest; response: IncomingMessage; destroy(): void }
function lease(port: number, token: string): Promise<Lease> {
  const result = Promise.withResolvers<Lease>();
  const req = request({ hostname: "127.0.0.1", port, path: "/internal/lease", agent: false, headers: { "x-service-token": token } }, res => {
    res.on("error", () => {});
    res.resume();
    if (res.statusCode !== 200) { res.destroy(); result.reject(new Error(`lease returned ${res.statusCode}`)); return; }
    result.resolve({ request: req, response: res, destroy() { req.destroy(); res.destroy(); } });
  });
  req.on("error", result.reject);
  req.end();
  return result.promise;
}

async function fixture(t: TestContext, managed = true, upstream?: string) {
  const root = await mkdtemp(join(tmpdir(), "service-lifecycle-"));
  const directory = join(root, "private");
  let service: StartedService | undefined;
  const leases: Lease[] = [];
  t.after(async () => {
    for (const held of leases) held.destroy();
    await service?.close(true);
    await rm(root, { recursive: true, force: true });
  });
  await ensurePrivateDirectory(directory);
  if (upstream) await writePrivateFile(join(directory, "options.json"), JSON.stringify({ providers: { demo: {
    protocol: "responses", baseURL: upstream, key: { id: "main", key: "local-key" }, models: ["test"], balance: false,
    http1Only: true, stateDir: join(directory, "state"),
  } } }));
  service = await startService(directory, 0, managed);
  const connection = () => readFile(join(directory, "service.json"), "utf8").then(text => JSON.parse(text) as { port: number; token: string });
  const first = await connection();
  const origin = `http://127.0.0.1:${service.port}`;
  return {
    directory, origin, first, connection,
    get service() { return service!; },
    async lease() { const held = await lease(service!.port, (await connection()).token); leases.push(held); return held; },
    async replace() { service = await startService(directory, first.port, managed); return service; },
    async control(path: string, method = "GET", headers: Record<string, string> = { "x-service-token": first.token }) {
      const response = await fetch(origin + path, { method, headers, signal: AbortSignal.timeout(2000) });
      const text = await response.text();
      return { status: response.status, text };
    },
  };
}

async function available(origin: string) {
  const editor = await fetch(origin, { signal: AbortSignal.timeout(2000) });
  assert.equal(editor.status, 200);
  await editor.text();
  const health = await fetch(origin + "/internal/health", { signal: AbortSignal.timeout(2000) });
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { service: "advanced-provider", version: serviceVersion });
}

async function gone(service: StartedService, directory: string, origin: string) {
  await service.closed;
  await assert.rejects(readFile(join(directory, "service.json")), { code: "ENOENT" });
  await assert.rejects(fetch(origin + "/internal/health"), error => (error as Error & { cause: NodeJS.ErrnoException }).cause?.code === "ECONNREFUSED");
}

test("managed service survives a lease gap within the idle grace and stops after it", { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const first = await f.lease();
  first.destroy();
  await delay(50);
  // 宿主重载时旧宿主先退出、新宿主稍后才租用；宽限期内服务保持可用。
  t.mock.timers.tick(managedIdleGraceMs - 1);
  await available(f.origin);
  const second = await f.lease();
  // 新租约取消待停；此前的宽限计时不会误停。
  t.mock.timers.tick(managedIdleGraceMs * 2);
  await available(f.origin);
  second.destroy();
  await delay(50);
  // 最后一个租约关闭后，宽限期结束才真正停止并释放监听、发现文件和锁。
  t.mock.timers.tick(managedIdleGraceMs - 1);
  await available(f.origin);
  t.mock.timers.tick(1);
  await f.service.closed;
  t.mock.timers.reset();
  await gone(f.service, f.directory, f.origin);
  await f.replace();
  assert.notEqual((await f.connection()).token, f.first.token);
  const replacement = await f.lease();
  await available(f.origin);
  replacement.destroy();
});

test("managed first lease deadline closes an orphan after eight seconds", { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  t.mock.timers.tick(8000);
  await f.service.closed;
  t.mock.timers.reset();
  await gone(f.service, f.directory, f.origin);
});

test("first valid lease cancels the startup deadline without idle expiry", { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  const held = await f.lease();
  t.mock.timers.tick(8000);
  await available(f.origin);
  held.destroy();
  await delay(50);
  t.mock.timers.tick(managedIdleGraceMs);
  await f.service.closed;
  t.mock.timers.reset();
  await gone(f.service, f.directory, f.origin);
});

test("lease and restart enforce service token, origin and method boundaries", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.lease();
  for (const [path, method, wrongMethod] of [["/internal/lease", "GET", "POST"], ["/internal/restart", "POST", "GET"]]) {
    for (const headers of [{}, { "x-service-token": "wrong" }, { "x-service-token": f.first.token, Origin: f.origin }]) {
      assert.equal((await f.control(path, method, headers)).status, 403);
    }
    assert.equal((await f.control(path, wrongMethod)).status, 405);
  }
  await available(f.origin);
});

test("independent lease and restart are no-ops, explicit stop remains effective", { timeout: 30000 }, async t => {
  const f = await fixture(t, false);
  const before = await (await fetch(f.origin)).text();
  const leaseResponse = await fetch(f.origin + "/internal/lease", { headers: { "x-service-token": f.first.token }, signal: AbortSignal.timeout(2000) });
  assert.equal(leaseResponse.status, 200);
  await leaseResponse.body?.cancel();
  assert.equal((await f.control("/internal/restart", "POST")).status, 204);
  assert.equal(await (await fetch(f.origin)).text(), before);
  assert.deepEqual(await f.connection(), f.first);
  await available(f.origin);
  assert.equal((await f.control("/internal/stop", "POST")).status, 202);
  await gone(f.service, f.directory, f.origin);
});

test("page restart endpoint requires authorized JSON and closes the service for replacement", { timeout: 30000 }, async t => {
  const f = await fixture(t, true);
  const html = await (await fetch(f.origin)).text();
  const token = /<meta name="page-token" content="([^"]*)"/.exec(html)![1];
  const post = (headers: Record<string, string>, body: string) => fetch(f.origin + "/api/service/restart", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: f.origin, ...headers }, body, signal: AbortSignal.timeout(2000),
  });
  const status = async (headers: Record<string, string>, body: string) => {
    const response = await post(headers, body);
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await status({}, "{}"), 403);
  assert.equal(await status({ "X-Page-Token": token }, "{bad"), 400);
  assert.equal(await status({ "X-Page-Token": token }, '{"extra":1}'), 400);
  const response = await post({ "X-Page-Token": token }, "{}");
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { accepted: true });
  await gone(f.service, f.directory, f.origin);
});

async function streamingFixture(t: TestContext) {
  const disconnected = Promise.withResolvers<void>();
  const upstream = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request before observing response disconnect */ }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"held","status":"in_progress"}}\n\n');
    res.once("close", () => disconnected.resolve());
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    upstream.closeAllConnections();
    const stopped = Promise.withResolvers<void>();
    upstream.close(() => stopped.resolve());
    await stopped.promise;
  });
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const f = await fixture(t, true, `http://127.0.0.1:${address.port}/v1`);
  const held = await f.lease();
  const manifest = await f.control("/internal/manifest");
  const revision = JSON.parse(manifest.text).registrationRevision;
  const response = await fetch(f.origin + "/internal/providers/demo/accounts/main/v1/responses", {
    method: "POST", headers: { "x-service-token": f.first.token, "x-service-registration": revision, "content-type": "application/json" },
    body: JSON.stringify({ model: "test", input: "held stream", stream: true }), signal: AbortSignal.timeout(4000),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  t.after(() => reader.cancel().catch(() => {}));
  return { f, held, reader, disconnected: disconnected.promise };
}

async function streamClosed(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try { while (!(await reader.read()).done) {} }
  catch (error) { assert.ok(error instanceof TypeError || (error as Error).name === "AbortError"); }
}

test("managed restart aborts live SSE immediately and old leases cannot stop the replacement", { timeout: 30000 }, async t => {
  const { f, held, reader, disconnected } = await streamingFixture(t);
  const leaseEnded = Promise.withResolvers<void>();
  held.response.once("close", () => leaseEnded.resolve());
  const stopped = await f.control("/internal/restart", "POST");
  assert.equal(stopped.status, 202);
  assert.deepEqual(JSON.parse(stopped.text), { accepted: true });
  await Promise.all([f.service.closed, disconnected, streamClosed(reader), leaseEnded.promise]);
  await gone(f.service, f.directory, f.origin);
  await f.replace();
  await f.lease();
  held.destroy();
  assert.notEqual((await f.connection()).token, f.first.token);
  await available(f.origin);
});

test("force upgrades an in-progress graceful close without waiting for the drain deadline", { timeout: 30000 }, async t => {
  const { f, reader, disconnected } = await streamingFixture(t);
  const graceful = f.service.close();
  await f.service.close(true);
  await Promise.all([graceful, disconnected, streamClosed(reader)]);
  await gone(f.service, f.directory, f.origin);
});
