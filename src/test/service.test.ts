import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startService, type StartedService } from "../lib/page-service.ts";
import { connectService } from "../lib/service-client.ts";
import { createHooks, type HostConfig } from "../lib/provider-plugin.ts";
import { modelHeader, serviceDirectory, serviceVersion } from "../lib/service-contract.ts";
import { ensurePrivateDirectory } from "../lib/private-files.ts";
import { writePrivateFile } from "../lib/session-store.ts";

// Exercise the actual loopback listener, client, adapter and upstream transport.
test("independent service owns secrets, revision, streaming and restart identity", async t => {
  const parent = await mkdtemp(join(tmpdir(), "provider-service-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = parent;
  let service: StartedService | undefined;
  const received: { url?: string; authorization?: string; private?: string; token?: string; cookie?: string }[] = [];
  const disconnected = Promise.withResolvers<void>();
  let liveStream: ServerResponse | undefined;
  let imageBody: Uint8Array | undefined;
  const upstream = createServer(async (req, res) => {
    received.push({ url: req.url, authorization: req.headers.authorization, private: req.headers["x-model-secret"] as string,
      token: req.headers["x-service-token"] as string, cookie: req.headers.cookie });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (req.url?.startsWith("/v1/images/edits")) {
      imageBody = bytes;
      res.setHeader("content-type", "application/json");
      res.end('{"data":[{"b64_json":"image"}]}');
      return;
    }
    const body = bytes.toString("utf8");
    if (JSON.parse(body).stream) {
      liveStream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"stream","status":"in_progress"}}\n\n');
      res.once("close", () => disconnected.resolve());
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "response", object: "response", output: [], status: "completed" }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(async () => {
    await service?.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    await rm(parent, { recursive: true, force: true });
  });
  service = await startService(serviceDirectory(), 0);
  const origin = `http://127.0.0.1:${service.port}`;
  const connection = JSON.parse(await readFile(join(serviceDirectory(), "service.json"), "utf8"));
  const html = await (await fetch(origin)).text();
  const pageToken = /name="page-token" content="([^"]+)"/.exec(html)![1];
  assert.notEqual(pageToken, connection.token);
  const page = (action: string, body: unknown, token = pageToken) => fetch(origin + "/api/config/" + action, {
    method: "POST", headers: { origin, "content-type": "application/json", "x-page-token": token }, body: JSON.stringify(body),
  });
  const initial = await connectService(service.port);
  const initialPage = await (await page("get", {})).json();
  assert.equal(initialPage.overviewRange, "30d");
  assert.equal((await page("layout", { overviewRange: "today" })).status, 400);
  assert.equal((await page("layout", { overviewRange: "24h" })).status, 204);
  assert.deepEqual(initialPage.cardLayout, { provider: false, template: false });
  assert.equal((await page("layout", { kind: "provider", cards: "false" })).status, 400);
  assert.equal((await page("layout", { kind: "template", cards: true })).status, 204);
  assert.deepEqual(await (await page("get", {})).json(), { ...initialPage, overviewRange: "24h", cardLayout: { provider: false, template: true } });
  assert.deepEqual(initial.manifest.slots, []);
  assert.equal((await page("get", {}, connection.token)).status, 403);
  assert.equal((await fetch(origin + "/internal/manifest", { headers: { "x-service-token": pageToken } })).status, 403);
  assert.equal((await fetch(origin + "/internal/manifest", { headers: { "x-service-token": connection.token, origin } })).status, 403);
  const hostileHost = await new Promise<number>((resolve, reject) => {
    const request = httpRequest(origin + "/internal/manifest", { headers: { host: "localhost:" + service!.port, "x-service-token": connection.token } }, response => {
      response.resume();
      resolve(response.statusCode!);
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(hostileHost, 403);
  const occupied = createServer((_, response) => response.end("not a service"));
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  const occupiedAddress = occupied.address();
  assert.ok(occupiedAddress && typeof occupiedAddress === "object");
  await assert.rejects(connectService(occupiedAddress.port), /其他程序/);
  occupied.closeAllConnections();
  await new Promise<void>(resolve => occupied.close(() => resolve()));
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress === "object");
  const upstreamPort = upstreamAddress.port;
  const options = { providers: { demo: { protocol: "responses", baseURL: `http://127.0.0.1:${upstreamPort}/v1`,
    key: { id: "main", key: "private-inference-key", cred: "private-checkin" }, balance: "openai", stateDir: join(parent, "state"),
    models: {
      model: { id: "shared", name: "Model", tool_call: true, headers: { "x-model-secret": "private-model-value" } },
      image: { id: "shared", name: "Image", tool_call: false, modalities: { output: ["image"] }, headers: { "x-model-secret": "private-image-value" } },
    },
    checkin: { type: "code", source: "return { outcome: 'claimed' };" } } } };
  const saved = await page("set", { options, revision: initialPage.revision });
  assert.equal(saved.status, 200);
  const value = await saved.json();
  assert.notEqual(value.revision, initialPage.revision);
  assert.equal((await page("set", { options, revision: initialPage.revision })).status, 409);
  const fresh = await connectService(service.port);
  assert.notEqual(fresh.manifest.registrationRevision, initial.manifest.registrationRevision);
  assert.equal(value.registrationChanged, true);
  assert.doesNotMatch(JSON.stringify(fresh.manifest), /private-/);
  const stale = await initial.request(new Request(origin + "/internal/providers/demo/registration"));
  assert.equal(stale.status, 409);
  const stored: unknown[] = [];
  const hooks = createHooks(0, { client: { auth: { set: request => stored.push(request) } } }, fresh);
  const cfg: HostConfig = {};
  await hooks.config!(cfg);
  const serialized = JSON.stringify({ cfg, stored });
  assert.doesNotMatch(serialized, /private-inference-key|private-model-value/);
  assert.match(serialized, /advanced-provider:demo:main/);
  const endpoint = origin + "/internal/providers/demo/accounts/main";
  assert.equal((await fresh.request(new Request(endpoint + "/models", { method: "POST" }))).status, 405);
  assert.equal((await fresh.request(new Request(endpoint + "/unknown"))).status, 404);
  assert.equal((await fresh.request(new Request(origin + "/internal/providers/demo/accounts/absent/models"))).status, 401);
  assert.equal((await fresh.request(new Request(endpoint + "/checkin", { method: "POST", body: "invalid" }))).status, 404);
  assert.ok(!Object.hasOwn(hooks.auth!, "checkin"));
  const loader = await hooks.auth!.loader();
  const request = (stream: boolean) => loader.fetch(loader.baseURL + "/responses?mode=test", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer host-key", cookie: "host-cookie", [modelHeader]: "model" },
    body: JSON.stringify({ model: "model", input: "hello", stream }),
  });
  assert.equal((await loader.fetch("https://unrelated.invalid/responses")).status, 400);
  const unknown = await hooks.auth!.loader(() => ({ key: "private-inference-key" }));
  assert.equal((await unknown.fetch(loader.baseURL + "/responses")).status, 401);
  const response = await request(false);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).id, "response");
  assert.deepEqual(received[0], { url: "/v1/responses?mode=test", authorization: "Bearer private-inference-key", private: "private-model-value", token: undefined, cookie: undefined });
  const streaming = await request(true);
  const reader = streaming.body!.getReader();
  assert.equal((await reader.read()).done, false);
  await reader.cancel();
  await disconnected.promise;
  const binary = new Uint8Array([0, 255, 128, 10, 13, 42]);
  const image = await loader.fetch(loader.baseURL + "/images/edits?binary=1", { method: "POST",
    headers: { "content-type": "multipart/form-data; boundary=boundary", [modelHeader]: "image" }, body: binary });
  assert.equal(image.status, 200);
  await image.json();
  assert.deepEqual(imageBody, Buffer.from(binary));
  assert.equal(received.at(-1)!.private, "private-image-value");
  const accepted = await request(true);
  const acceptedReader = accepted.body!.getReader();
  await acceptedReader.read();
  const replacement = structuredClone(options);
  replacement.providers.demo.key.key = "private-replacement-key";
  replacement.providers.demo.models.model.headers["x-model-secret"] = "private-replacement-model";
  const changed = await page("set", { options: replacement, revision: value.revision });
  assert.equal(changed.status, 200);
  const changedValue = await changed.json();
  assert.equal(changedValue.registrationChanged, false);
  assert.equal((await connectService(service.port)).manifest.registrationRevision, fresh.manifest.registrationRevision);
  await hooks.config!({});
  await hooks.provider!.models();
  const liveResponse = await request(false);
  assert.equal(liveResponse.status, 200);
  await liveResponse.json();
  assert.equal(received.at(-1)!.authorization, "Bearer private-replacement-key");
  assert.equal(received.at(-1)!.private, "private-replacement-model");
  liveStream!.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"accepted-old","status":"completed","output":[]}}\n\n');
  let remaining = "";
  const decoder = new TextDecoder();
  for (;;) {
    const chunk = await acceptedReader.read();
    if (chunk.done) break;
    remaining += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(remaining, /response.completed/);
  const reloaded = createHooks(0, {}, await connectService(service.port));
  const replacementLoader = await reloaded.auth!.loader();
  const nextResponse = await replacementLoader.fetch(replacementLoader.baseURL + "/responses", { method: "POST",
    headers: { "content-type": "application/json", [modelHeader]: "model" }, body: '{"model":"shared","input":"after save"}' });
  assert.equal(nextResponse.status, 200);
  await nextResponse.json();
  assert.equal(received.at(-1)!.authorization, "Bearer private-replacement-key");
  Object.assign(replacement.providers.demo, { name: "Renamed" });
  assert.equal((await (await page("set", { options: replacement, revision: changedValue.revision })).json()).registrationChanged, true);
  await assert.rejects(hooks.config!({}), /供应商注册已变更/);
  await assert.rejects(hooks.provider!.models(), /供应商注册已变更/);
  await assert.rejects(hooks.auth!.usage!(), /供应商注册已变更/);
  assert.equal((await request(false)).status, 409);
  const stoppedRevision = fresh.manifest.registrationRevision;
  await service.close();
  service = undefined;
  await assert.rejects(fresh.request(new Request(origin + "/internal/providers/demo/registration")), /服务不可用/);
  service = await startService(serviceDirectory(), 0);
  const restarted = await connectService(service.port);
  const restartedHtml = await (await fetch(restarted.origin)).text();
  const restartedToken = /name="page-token" content="([^"]+)"/.exec(restartedHtml)![1];
  const restored = await fetch(restarted.origin + "/api/config/get", {
    method: "POST", headers: { origin: restarted.origin, "content-type": "application/json", "x-page-token": restartedToken }, body: "{}",
  });
  const preferences = await restored.json();
  assert.equal(preferences.overviewRange, "24h");
  assert.deepEqual(preferences.cardLayout, { provider: false, template: true });
  assert.notEqual(restarted.manifest.registrationRevision, stoppedRevision);
  assert.equal(restarted.manifest.slots[0]!.id, "demo");
  const stop = await restarted.request(new Request(restarted.origin + "/internal/stop", { method: "POST" }));
  assert.equal(stop.status, 202);
  await service.closed;
});

test("client re-leases and refreshes its token and manifest when the service restarts on the same port", async t => {
  const parent = await mkdtemp(join(tmpdir(), "provider-reconnect-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = parent;
  let service: StartedService | undefined;
  t.after(async () => {
    await service?.close();
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    await rm(parent, { recursive: true, force: true });
  });
  service = await startService(serviceDirectory(), 0);
  const port = service.port;
  const client = await connectService(port);
  const previousRevision = client.manifest.registrationRevision;
  await service.close();
  service = await startService(serviceDirectory(), port);
  const deadline = Date.now() + 5000;
  while (client.manifest.registrationRevision === previousRevision && Date.now() < deadline) await delay(50);
  assert.notEqual(client.manifest.registrationRevision, previousRevision);
  const manifest = await client.request(new Request(client.origin + "/internal/manifest"));
  assert.equal(manifest.status, 200);
  assert.equal((await manifest.json()).registrationRevision, client.manifest.registrationRevision);
  assert.equal((await client.request(new Request(client.origin + "/internal/stop", { method: "POST" }))).status, 202);
  await service.closed;
});

async function closeListener(server: Server) {
  server.closeAllConnections();
  if (!server.listening) return;
  const closed = Promise.withResolvers<void>();
  server.close(error => error ? closed.reject(error) : closed.resolve());
  await closed.promise;
}

// Real control-plane HTTP and discovery, without loading a plugin or upstream.
async function connectionFixture(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), "provider-connection-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = parent;
  const directory = serviceDirectory();
  const file = join(directory, "service.json");
  const token = randomBytes(32).toString("base64url");
  const requests: { path: string; method: string; token?: string }[] = [];
  const errors: unknown[] = [];
  let handler: ((req: IncomingMessage, res: ServerResponse) => boolean | Promise<boolean>) | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  const server = createServer((req, res) => {
    void (async () => {
      requests.push({ path: req.url!, method: req.method!, token: req.headers["x-service-token"] as string | undefined });
      if (await handler?.(req, res)) return;
      if (req.url === "/internal/health") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ service: "advanced-provider", version: serviceVersion }));
      } else if (req.headers["x-service-token"] !== token) {
        res.writeHead(403).end();
      } else if (req.url === "/internal/restart" || req.url === "/internal/lease") {
        res.writeHead(204).end();
      } else if (req.url === "/internal/manifest") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ registrationRevision: "fixture-revision", slots: [] }));
      } else {
        res.writeHead(404).end();
      }
    })().catch(error => { errors.push(error); res.destroy(); });
  });
  t.after(async () => {
    try { await cleanup?.(); }
    finally {
      await closeListener(server);
      if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
      await rm(parent, { recursive: true, force: true });
    }
    assert.deepEqual(errors, [], "the control-plane fixture handled every request");
  });
  // Create the private child rather than securing mkdtemp's inherited owner on Windows.
  await ensurePrivateDirectory(directory);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const publish = (text = JSON.stringify({ port, token })) => writePrivateFile(file, text);
  await publish();
  return { directory, file, token, port, server, requests, publish,
    handle: (next: NonNullable<typeof handler>) => { handler = next; },
    onCleanup: (next: NonNullable<typeof cleanup>) => { cleanup = next; } };
}

test("connectService waits through 503 readiness before authenticating an independent service", async t => {
  const fixture = await connectionFixture(t);
  let checks = 0;
  fixture.handle((req, res) => {
    if (req.url !== "/internal/health") return false;
    if (++checks > 2) return false;
    res.writeHead(503).end("starting");
    return true;
  });
  const before = await readFile(fixture.file, "utf8");
  const client = await connectService(fixture.port);
  assert.deepEqual(client.manifest, { registrationRevision: "fixture-revision", slots: [] });
  assert.equal(await readFile(fixture.file, "utf8"), before);
  assert.deepEqual(fixture.requests.map(({ path }) => path), [
    "/internal/health", "/internal/health", "/internal/health",
    "/internal/lease", "/internal/manifest",
  ]);
  assert.deepEqual(fixture.requests.slice(3), [
    { path: "/internal/lease", method: "GET", token: fixture.token },
    { path: "/internal/manifest", method: "GET", token: fixture.token },
  ]);
});

test("connectService rechecks when discovery disappears after a ready response", async t => {
  const fixture = await connectionFixture(t);
  const staleToken = randomBytes(32).toString("base64url");
  await fixture.publish(JSON.stringify({ port: fixture.port, token: staleToken }));
  let checks = 0;
  fixture.handle(async (req, res) => {
    if (req.url !== "/internal/health") return false;
    if (++checks === 1) await rm(fixture.file);
    else await fixture.publish();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ service: "advanced-provider", version: serviceVersion }));
    return true;
  });
  const client = await connectService(fixture.port);
  assert.equal(client.manifest.registrationRevision, "fixture-revision");
  assert.equal(checks, 2);
  assert.deepEqual(fixture.requests.map(({ path }) => path), [
    "/internal/health", "/internal/health", "/internal/lease", "/internal/manifest",
  ]);
  assert.ok(fixture.requests.slice(2).every(request => request.token === fixture.token), "no control request uses vanished discovery's token");
  assert.deepEqual(JSON.parse(await readFile(fixture.file, "utf8")), { port: fixture.port, token: fixture.token });
});

test("connectService rejects foreign identity and retries independent mismatched versions without touching discovery", async t => {
  for (const scenario of [
    { name: "foreign identity", body: { service: "foreign-service", version: 4 }, error: /端口被其他程序占用/,
      paths: ["/internal/health"] },
    { name: "version two", body: { service: "advanced-provider", version: 2 }, error: /版本不匹配/,
      paths: ["/internal/health", "/internal/restart"] },
  ]) await t.test(scenario.name, async t => {
    const fixture = await connectionFixture(t);
    fixture.handle((req, res) => {
      if (req.url !== "/internal/health") return false;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(scenario.body));
      return true;
    });
    const before = await readFile(fixture.file, "utf8");
    await assert.rejects(connectService(fixture.port), scenario.error);
    assert.equal(await readFile(fixture.file, "utf8"), before);
    assert.deepEqual(fixture.requests.map(({ path }) => path), scenario.paths);
  });
});

test("connectService rejects malformed discovery without rewriting it or calling controls", async t => {
  for (const [name, text] of [
    ["invalid JSON", "{not-json"],
    ["invalid port", JSON.stringify({ port: 0, token: "a".repeat(43) })],
    ["invalid token", JSON.stringify({ port: 12345, token: "not-a-service-token" })],
  ] as const) await t.test(name, async t => {
    const fixture = await connectionFixture(t);
    await fixture.publish(text);
    await assert.rejects(connectService(fixture.port), /服务连接信息无效/);
    assert.equal(await readFile(fixture.file, "utf8"), text);
    assert.deepEqual(fixture.requests.map(({ path }) => path), ["/internal/health"]);
  });
});

test("connectService rejects discovery at another live port without retiring either listener", async t => {
  const fixture = await connectionFixture(t);
  const otherRequests: string[] = [];
  const other = createServer((req, res) => {
    otherRequests.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ service: "advanced-provider", version: serviceVersion }));
  });
  // Keep teardown inside the fixture's cleanup, before its isolated home is removed.
  fixture.onCleanup(() => closeListener(other));
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  const address = other.address();
  assert.ok(address && typeof address === "object");
  const before = JSON.stringify({ port: address.port, token: fixture.token });
  await fixture.publish(before);
  await assert.rejects(connectService(fixture.port), /服务已在其他端口运行/);
  assert.equal(await readFile(fixture.file, "utf8"), before);
  assert.deepEqual(fixture.requests.map(({ path }) => path), ["/internal/health"]);
  assert.deepEqual(otherRequests, ["/internal/health"]);
  assert.equal(other.listening, true);
  assert.equal(fixture.server.listening, true);
});

test("connectService rejects unexpected version-restart status without leasing or changing discovery", async t => {
  for (const status of [200, 301, 403, 503]) await t.test(String(status), async t => {
    const fixture = await connectionFixture(t);
    fixture.handle((req, res) => {
      if (req.url === "/internal/health") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ service: "advanced-provider", version: 2 }));
        return true;
      }
      if (req.url !== "/internal/restart") return false;
      res.writeHead(status, { location: "/internal/lease" }).end("not accepted");
      return true;
    });
    const before = await readFile(fixture.file, "utf8");
    await assert.rejects(connectService(fixture.port), /服务重启失败，请手动停止服务后重新加载插件/);
    assert.equal(await readFile(fixture.file, "utf8"), before);
    assert.deepEqual(fixture.requests, [
      { path: "/internal/health", method: "GET", token: undefined },
      { path: "/internal/restart", method: "POST", token: fixture.token },
    ]);
    assert.equal(fixture.server.listening, true);
  });
});

function directControl(port: number, path: string, token?: string, method = "GET") {
  const result = Promise.withResolvers<{ status: number; body: string }>();
  const req = httpRequest({ hostname: "127.0.0.1", port, path, method, agent: false,
    headers: token ? { "x-service-token": token } : {} }, res => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", chunk => { body += chunk; });
    res.once("error", result.reject);
    res.once("end", () => result.resolve({ status: res.statusCode!, body }));
  });
  req.setTimeout(1000, () => req.destroy(new Error("control request timed out")));
  req.once("error", result.reject);
  req.end();
  return result.promise;
}

async function stopPublishedService(file: string, port: number) {
  const deadline = Date.now() + 5000;
  let stopping = false;
  for (;;) {
    let config: { port: number; token: string } | undefined;
    try { config = JSON.parse(await readFile(file, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (config) assert.equal(config.port, port, "cleanup only stops this test's listener");
    let refused = false;
    try {
      // Reread publication on each attempt: failure may occur while the child is
      // still replacing stale discovery, before connectService gets its lease.
      if (!stopping && config) {
        const response = await directControl(port, "/internal/stop", config.token, "POST");
        if (response.status === 202) stopping = true;
        else assert.ok(response.status === 403 || response.status === 503, "only a publication race or startup can defer cleanup stop");
      } else {
        await directControl(port, "/internal/health");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
      refused = true;
    }
    if (refused && !config) return;
    assert.ok(Date.now() < deadline, "the auto-started service releases its listener and discovery during cleanup");
    // This observes an external Bun process; local fake timers cannot advance it.
    await delay(20);
  }
}

test("503 then refused starts a managed replacement whose lease outlives the total abort signal", async t => {
  const fixture = await connectionFixture(t);
  fixture.handle((req, res) => {
    if (req.url !== "/internal/health") return false;
    // Close acceptance after delivering 503, but leave the stale discovery in place.
    // The next readiness iteration must switch from waiting to the launch path.
    res.once("finish", () => { fixture.server.close(); });
    res.writeHead(503).end("retiring");
    return true;
  });
  const total = new AbortController();
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  let totalSignals = 0;
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds !== 18_000) return originalTimeout(milliseconds);
    totalSignals++;
    return total.signal;
  });
  // Bound startup failures independently of the controlled 18-second signal.
  const deadline = setTimeout(() => total.abort(new Error("test service startup exceeded eight seconds")), 8000);
  fixture.onCleanup(async () => {
    clearTimeout(deadline);
    total.abort();
    await stopPublishedService(fixture.file, fixture.port);
  });
  const client = await connectService(fixture.port);
  clearTimeout(deadline);
  assert.equal(totalSignals, 1);
  const before = await readFile(fixture.file, "utf8");
  const replacement = JSON.parse(before) as { port: number; token: string };
  assert.equal(replacement.port, fixture.port);
  assert.notEqual(replacement.token, fixture.token);
  assert.deepEqual(fixture.requests, [{ path: "/internal/health", method: "GET", token: undefined }]);
  total.abort(new Error("the handshake deadline has elapsed"));
  // This crosses a separate Bun process: fake timers cannot drive its OS socket-close
  // notification if the client incorrectly retained the handshake's abort listener.
  await delay(50);
  const health = await directControl(fixture.port, "/internal/health");
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { service: "advanced-provider", version: serviceVersion });
  const response = await client.request(new Request(client.origin + "/internal/manifest"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), client.manifest);
  assert.equal(await readFile(fixture.file, "utf8"), before);
});

test("version mismatch replaces the managed v6 service that lacks automatic follow-up settings", async t => {
  const fixture = await connectionFixture(t);
  let restartRequests = 0;
  fixture.handle((req, res) => {
    if (req.url === "/internal/health") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ service: "advanced-provider", version: 6 }));
      return true;
    }
    if (req.url !== "/internal/restart") return false;
    restartRequests++;
    assert.equal(req.headers["x-service-token"], fixture.token);
    // 受管旧服务接受重启：应答 202 后关闭自身，新版本服务随后被启动。
    res.once("finish", () => { fixture.server.close(); });
    res.writeHead(202, { "content-type": "application/json" }).end('{"accepted":true}');
    return true;
  });
  fixture.onCleanup(() => stopPublishedService(fixture.file, fixture.port));
  const client = await connectService(fixture.port);
  assert.equal(restartRequests, 1, "version mismatch requests exactly one restart");
  assert.deepEqual(fixture.requests.map(({ path }) => path), ["/internal/health", "/internal/restart"]);
  const published = JSON.parse(await readFile(fixture.file, "utf8")) as { port: number; token: string };
  assert.equal(published.port, fixture.port);
  assert.notEqual(published.token, fixture.token, "the launched service replaces the mismatched instance");
  assert.equal((await directControl(fixture.port, "/internal/health")).status, 200);
  assert.deepEqual(await (await fetch(client.origin + "/internal/manifest", { headers: { "x-service-token": published.token } })).json(), client.manifest);
});
