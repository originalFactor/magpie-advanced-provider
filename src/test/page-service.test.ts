import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { balancePresets } from "../lib/balance/registry.ts";
import { presets } from "../lib/checkin/registry.ts";
import { createPageServer, startService, type StartedService } from "../lib/page-service.ts";
import { ensurePageRelay } from "../lib/page-relay.ts";
import { createServiceState } from "../lib/service-config.ts";
import { ensurePrivateDirectory } from "../lib/private-files.ts";
import { writePrivateFile } from "../lib/session-store.ts";
import { BODY_LIMIT } from "../lib/session-http.ts";
import { ProviderCapabilities } from "../lib/provider-capabilities.ts";
import { TelegramLogins } from "../lib/telegram/login.ts";
import { TelegramSessions } from "../lib/telegram/session.ts";

const binding = { id: "personal", apiId: 12345, apiHash: "0123456789abcdef0123456789abcdef" };
const registry = { apiId: binding.apiId, apiHash: binding.apiHash, accounts: [binding.id] };
async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  const closed = once(server, "close");
  server.close();
  await closed;
}
async function pageToken(base: string) {
  const html = await (await fetch(base)).text();
  const token = html.match(/name="page-token" content="([\w-]{43})"/)?.[1];
  assert.ok(token);
  return token;
}
async function fixture(t: TestContext, factory: ConstructorParameters<typeof TelegramLogins>[1] = async () => {
  throw new Error("synthetic private error");
}) {
  const root = await mkdtemp(join(tmpdir(), "telegram-page-"));
  const directory = join(root, "private");
  await ensurePrivateDirectory(directory);
  await writePrivateFile(join(directory, "options.json"), JSON.stringify({ providers: {}, global: { telegramAccounts: registry } }));
  const sessions = new TelegramSessions(directory);
  const logins = new TelegramLogins(sessions, factory);
  const state = await createServiceState(directory, logins);
  const server = createPageServer(logins, state, "service-token-fixture");
  const base = `http://127.0.0.1:${await listen(server)}/`;
  t.after(async () => {
    await close(server);
    await state.close();
    await rm(root, { force: true, recursive: true });
  });
  const token = await pageToken(base);
  const headers = { Origin: "null", "X-Page-Token": token, "Content-Type": "application/json" };
  const api = (action: string, body: unknown = binding, overrides = {}) => fetch(`${base}api/telegram/${action}`, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body),
  });
  const config = (action: string, body: unknown = {}, overrides = {}) => fetch(`${base}api/config/${action}`, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body),
  });
  return { base, token, api, config, headers, sessions, logins };
}

test("配置页按供应商查看和移除持久化能力标记，并校验令牌与记录 ID", async (t) => {
  const { base, config, headers } = await fixture(t);
  const root = await mkdtemp(join(tmpdir(), "page-capabilities-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = await (await config("get")).json();
  const options = { providers: { a: { baseURL: "https://upstream.example/v1", key: "secret", models: ["m"], stateDir: root },
    b: { baseURL: "https://upstream.example/v1", key: "other", models: ["m"], stateDir: root } } };
  assert.equal((await config("set", { options, revision: initial.revision })).status, 200);
  const a = new ProviderCapabilities(root, "a"), b = new ProviderCapabilities(root, "b");
  await a.markUnsupported(a.scope("websocket", "https://user:password@upstream.example/v1/responses?secret=hidden", { authorization: "Bearer secret" }));
  await b.markUnsupported(b.scope("compaction_trigger", "https://upstream.example/v1/responses", { authorization: "Bearer other" }, "m"));
  const api = (action: string, body: unknown, token = headers["X-Page-Token"]) => fetch(base + "api/capabilities/" + action, {
    method: "POST", headers: { ...headers, "X-Page-Token": token }, body: JSON.stringify(body),
  });
  assert.equal((await api("get", { providerId: "a" }, "wrong")).status, 403);
  assert.equal((await api("get", { providerId: "missing" })).status, 404);
  assert.equal((await api("remove", { providerId: "a", capabilityId: "../options" })).status, 400);
  const { capabilities } = await (await api("get", { providerId: "a" })).json();
  assert.equal(capabilities.length, 1);
  assert.equal(capabilities[0].url, "https://upstream.example/v1/responses");
  assert.equal(capabilities[0].supported, false);
  assert.doesNotMatch(JSON.stringify(capabilities), /password|secret|hidden/);
  assert.deepEqual(await (await api("remove", { providerId: "a", capabilityId: capabilities[0].id })).json(), { capabilities: [] });
  assert.deepEqual(await a.list(), []);
  assert.equal((await b.list()).length, 1);
});

test("host-assigned page port relays the editor and APIs without exposing internal routes", async (t) => {
  const { base } = await fixture(t);
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const server = await ensurePageRelay(port, base);
  assert.ok(server);
  t.after(() => close(server));
  const relay = `http://127.0.0.1:${port}`;
  const token = await pageToken(relay);
  const script = await fetch(relay + "/editor/app.js");
  assert.equal(script.status, 200);
  assert.ok((await script.arrayBuffer()).byteLength > 0);
  for (const origin of ["null", relay, "https://other.example"]) {
    const response = await fetch(relay + "/api/config/get", {
      method: "POST", headers: { Origin: origin, "X-Page-Token": token, "Content-Type": "application/json" }, body: "{}",
    });
    assert.equal(response.status, origin === "https://other.example" ? 403 : 200);
    await response.body?.cancel();
  }
  for (const path of ["/internal/health", "/internal/manifest", "/private.json", "/api/../internal/health"]) {
    assert.equal((await fetch(relay + path)).status, 403);
  }
  const req = request(relay, { headers: { Host: "127.0.0.1:1" } });
  req.end();
  const [response] = await once(req, "response");
  assert.equal(response.statusCode, 403);
  response.resume();
});

test("page relays keep a bounded count and close an idle listener first", async (t) => {
  const ports: number[] = [];
  for (let index = 0; index < 5; index++) {
    const reservation = createServer();
    ports.push(await listen(reservation));
    await close(reservation);
  }
  const servers: Server[] = [];
  t.after(async () => {
    for (const server of servers) {
      server.closeAllConnections?.();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  for (const port of ports.slice(0, 4)) {
    const server = await ensurePageRelay(port, "http://127.0.0.1:1/");
    assert.ok(server);
    servers.push(server);
  }
  const evicted = once(servers[0], "close");
  const fifth = await ensurePageRelay(ports[4], "http://127.0.0.1:1/");
  assert.ok(fifth);
  servers.push(fifth);
  await evicted;
  await assert.rejects(fetch(`http://127.0.0.1:${ports[0]}/`));
  const response = await fetch(`http://127.0.0.1:${ports[4]}/`);
  assert.equal(response.status, 502);
  await response.body?.cancel();
});

test("editor serves only relative, typed assets under a restricted policy and a listener-specific token", async (t) => {
  const { base, token } = await fixture(t);
  const response = await fetch(base + "index.html");
  const html = await response.text();
  assert.match(response.headers.get("content-type"), /^text\/html/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const csp = response.headers.get("content-security-policy");
  for (const directive of ["default-src 'none'", "img-src 'self' data:", "base-uri 'none'", "form-action 'none'", ...["connect", "script", "style"].map((key) => `${key}-src 'self' ${new URL(base).origin}`)]) assert.ok(csp.includes(directive));
  assert.ok(html.includes(token));
  assert.ok(!html.includes(binding.apiHash));
  assert.notEqual((await fixture(t)).token, token);
  const paths = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(paths.includes("service-bridge.js") && paths.includes("editor/app.js") && paths.includes("style.css"));
  // Magpie 在沙箱 iframe（不透明源）中打开配置页，静态资源不返回 CORS 头：模块脚本会被拦截，只能加载经典脚本。
  assert.doesNotMatch(html, /<script\b[^>]*\btype="module"/);
  for (const path of ["logic.js", "checkin-cron.js", "presets.js", "catalog.js", "telegram-config.js"]) {
    const asset = await fetch(base + path, { headers: { Origin: "null" } });
    assert.equal(asset.status, 200, path);
    assert.match(asset.headers.get("content-type"), /^text\/javascript/);
  }
  for (const path of paths) {
    assert.match(path, /^[a-z.-]+\.(css|js)$|^editor\/[a-z.-]+\.js$/);
    const asset = await fetch(base + path, { headers: { Origin: "null" } });
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), path.endsWith("css") ? /^text\/css/ : /^text\/javascript/);
    assert.equal(asset.headers.has("access-control-allow-origin"), false);
    assert.ok(!(await asset.text()).includes(token));
  }
  for (const path of ["boot.html", "boot.js", "package.json", "_magpie/bridge.js", "%2findex.html", "api/options"]) assert.equal((await fetch(base + path)).status, 404);
  assert.equal((await fetch(base, { method: "POST" })).status, 405);
  const req = request(base, { headers: { Host: "other.example" } });
  req.end();
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 403);
  res.resume();
});

test("editor initializes from the host catalog without exposing executable preset files", async t => {
  const { base } = await fixture(t);
  const html = await (await fetch(base)).text();
  const sandbox: { AutocompactLogic?: PageLogic } = {};
  for (const [, path] of html.matchAll(/<script src="([^"/]+)" defer>/g)) {
    runInNewContext(await (await fetch(base + path)).text(), sandbox);
    if (sandbox.AutocompactLogic) break;
  }
  const catalog = Array.from(presets.values(), preset => preset.metadata);
  assert.deepEqual(structuredClone([...sandbox.AutocompactLogic.PRESETS.values()]), catalog);
  const ids = [...balancePresets.keys()];
  assert.deepEqual(structuredClone(sandbox.AutocompactLogic.BALANCE_IDS), ids);
  assert.equal((await fetch(`${base}balance_presets/${ids[0]}/index.ts`)).status, 404);
  assert.equal((await fetch(`${base}checkin_presets/${catalog[0].id}/index.ts`)).status, 404);
});

test("sandbox preflight only allows authorized page APIs, no credentials, exact origin, nonce and saved binding required", async (t) => {
  const { base, api, headers, logins } = await fixture(t);
  const url = base + "api/telegram/status";
  const preflight = (origin: string, names: string) => fetch(url, { method: "OPTIONS", headers: { Origin: origin,
    "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": names } });
  const response = await preflight("null", "content-type,x-page-token");
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "null");
  assert.equal(response.headers.get("access-control-allow-methods"), "POST");
  assert.equal(response.headers.has("access-control-allow-credentials"), false);
  assert.equal((await preflight("null", "content-type,x-page-token,x-unexpected")).status, 403);
  assert.equal((await preflight("https://other.example", "content-type,x-page-token")).status, 403);
  assert.equal((await fetch(url, { headers })).status, 405);
  assert.equal((await api("status?x=1")).status, 400);
  assert.equal((await api("status", null)).status, 400);
  assert.equal((await api("status", { ...binding, password: "not allowed" })).status, 400);
  assert.equal((await api("status", binding, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await api("status", binding, { "X-Page-Token": "expired" })).status, 403);
  assert.equal((await api("status", binding, { Origin: "https://other.example" })).status, 403);
  assert.equal((await fetch(url, { method: "POST", headers: { "X-Page-Token": headers["X-Page-Token"] } })).status, 403);
  for (const change of [{ id: "work" }, { apiId: 123 }, { apiHash: "f".repeat(32) }]) {
    for (const action of ["status", "start", "forget"]) {
      const denied = await api(action, { ...binding, ...change });
      assert.equal(denied.status, 403);
      assert.ok(!(await denied.text()).includes(binding.apiHash));
    }
  }
  assert.deepEqual(await (await api("status", binding, { Origin: new URL(base).origin })).json(), { state: "empty" });
  logins.configure(undefined);
  assert.equal((await api("status")).status, 403);
});

test("checkin user agent endpoint requires page authorization and returns a Windows desktop Chrome UA", async t => {
  const { base, headers } = await fixture(t);
  const url = base + "api/checkin/user-agent";
  const post = (body: unknown = {}, overrides = {}) => fetch(url, {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body),
  });
  assert.equal((await post({}, { "X-Page-Token": "service-token-fixture" })).status, 403);
  assert.equal((await post({}, { Origin: "https://hostile.example" })).status, 403);
  assert.equal((await post({}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(url, { headers })).status, 405);
  assert.equal((await post({ extra: true })).status, 400);
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { userAgent } = await response.json();
  assert.match(userAgent, /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/\d+\.\d+\.\d+\.\d+ Safari\/537\.36$/);
});

test("login requests cap both declared and streamed JSON, and never echo a secret or SDK error", async (t) => {
  const { base, api, headers } = await fixture(t);
  const url = base + "api/telegram/password";
  assert.equal((await api("password", { flowId: "gone", password: "a".repeat(16384) })).status, 413);
  const req = request(url, { method: "POST", headers });
  req.write("a".repeat(8192));
  req.end("b".repeat(8193));
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 413);
  res.resume();
  assert.equal((await fetch(url, { method: "POST", headers, body: "{" })).status, 400);
  assert.equal((await api("password", { flowId: "gone", password: "" })).status, 400);
  for (const action of ["poll", "password", "cancel"]) {
    const response = await api(action, { flowId: "gone", ...(action === "password" ? { password: "private-value" } : {}) });
    assert.equal(response.status, 410);
    assert.ok(!(await response.text()).includes("private-value"));
  }
  const start = await api("start");
  assert.equal(start.status, 202);
  const { flowId } = await start.json();
  assert.match(flowId, /^[\w-]{43}$/);
  let result;
  const deadline = AbortSignal.timeout(3000);
  do {
    deadline.throwIfAborted();
    result = await (await api("poll", { flowId })).json();
  } while (result.state === "starting");
  assert.equal(result.state, "failed");
  assert.ok(!JSON.stringify(result).includes("synthetic private error"));
});

test("manual checkin uses page authorization and current saved account credentials", async t => {
  const { base, config, headers } = await fixture(t);
  const initial = await (await config("get")).json();
  const provider = { baseURL: "https://manual.example/v1", models: { m: {} }, checkinCron: "0 0 31 2 *",
    checkin: { type: "code", source: 'return { outcome: "claimed", credit: 2, streak: 3, until: "2027-01-01", message: ctx.key + ":" + ctx.credential, secret: ctx.credential };' },
    key: [{ id: "one", key: "private-key", cred: "private-cred" }, { id: "blank", key: "other", cred: " " },
      { id: "pool", keys: [{ key: "member", cred: "member-credential" }] }] };
  const saved = await (await config("set", { revision: initial.revision, options: { providers: {
    manual: provider, disabled: { ...provider, enabled: false }, inactive: { ...provider, checkin: false },
  } } })).json();
  assert.equal(saved.registrationChanged, true);
  const body = { revision: saved.revision, providerId: "manual", keyId: "one" };
  const run = (value: unknown = body, overrides = {}) => fetch(base + "api/checkin/run", {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(value),
  });
  assert.equal((await run(body, { "X-Page-Token": "service-token-fixture" })).status, 403);
  assert.equal((await run(body, { Origin: "https://hostile.example" })).status, 403);
  assert.equal((await run(body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(base + "api/checkin/run", { headers })).status, 405);
  for (const value of [{ ...body, extra: true }, { ...body, keyId: "" }, { ...body, providerId: " " }, { revision: saved.revision }, []])
    assert.equal((await run(value)).status, 400);
  assert.equal((await run({ ...body, revision: initial.revision })).status, 409);
  assert.equal((await run({ ...body, providerId: "missing" })).status, 404);
  assert.equal((await run({ ...body, keyId: "missing" })).status, 404);
  for (const providerId of ["disabled", "inactive"]) assert.equal((await run({ ...body, providerId })).status, 422);
  for (const keyId of ["blank", "pool"]) assert.equal((await run({ ...body, keyId })).status, 422);
  const preflight = await fetch(base + "api/checkin/run", { method: "OPTIONS", headers: {
    Origin: "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type, x-page-token",
  } });
  assert.equal(preflight.status, 204);
  const response = await run();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { outcome: "claimed", credit: 2, streak: 3, until: "2027-01-01T00:00:00.000Z", message: "[REDACTED]:[REDACTED]" });
  provider.checkin.source = 'throw new Error("private-cred private-key");';
  const failedSave = await (await config("set", { revision: saved.revision, options: { providers: { manual: provider } } })).json();
  const failed = await run({ ...body, revision: failedSave.revision });
  assert.equal(failed.status, 200);
  assert.deepEqual(await failed.json(), { outcome: "failed", message: "签到执行失败，请检查签到代码或上游服务" });
});

test("single-account usage refresh enforces page authorization and saved account identity", async t => {
  const { base, config, headers } = await fixture(t);
  const initial = await (await config("get")).json();
  const saved = await (await config("set", { revision: initial.revision, options: { providers: {
    manual: { baseURL: "https://manual.example/v1", models: { m: {} }, balance: "none", key: [{ id: "one", key: "private-key" }, { id: "two", key: "private-key-two" }] },
    disabled: { baseURL: "https://disabled.example/v1", models: { m: {} }, enabled: false, balance: "none", key: "disabled-key" },
  } } })).json();
  const body = { revision: saved.revision, providerId: "manual", keyId: "one" };
  const run = (value: unknown = body, overrides = {}) => fetch(base + "api/usage/refresh", { method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(value) });
  assert.equal((await run(body, { "X-Page-Token": "service-token-fixture" })).status, 403);
  assert.equal((await run(body, { Origin: "https://hostile.example" })).status, 403);
  assert.equal((await run(body, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(base + "api/usage/refresh", { headers })).status, 405);
  for (const value of [{ ...body, extra: true }, { ...body, keyId: "" }, { ...body, providerId: " " }, []]) assert.equal((await run(value)).status, 400);
  assert.equal((await run({ ...body, revision: initial.revision })).status, 409);
  assert.equal((await run({ ...body, providerId: "missing" })).status, 404);
  assert.equal((await run({ ...body, keyId: "missing" })).status, 404);
  assert.equal((await run({ ...body, providerId: "disabled" })).status, 404);
  const response = await run();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { windows: [] });
});

test("provider model preview requires page authorization and returns only public model metadata", async t => {
  const { base, config, headers } = await fixture(t);
  const initial = await (await config("get")).json();
  const saved = await (await config("set", { revision: initial.revision, options: { providers: { demo: {
    baseURL: "https://preview.example/v1", key: "private-key", models: {
      alias: { id: "upstream-id", name: "Demo", headers: { "x-private": "secret-value" }, keys: "key-1" },
    },
  } } } })).json();
  const body = { revision: saved.revision, providerId: "demo" };
  const run = (value: unknown = body, overrides = {}) => fetch(base + "api/provider/models", {
    method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(value),
  });
  assert.equal((await run(body, { "X-Page-Token": "expired" })).status, 403);
  assert.equal((await run({ ...body, revision: initial.revision })).status, 409);
  assert.equal((await run({ ...body, providerId: "missing" })).status, 404);
  assert.equal((await run({ ...body, force: "true" })).status, 400);
  const response = await run({ ...body, force: true });
  assert.equal(response.status, 200);
  const preview = await response.json();
  assert.equal(preview.models.alias.id, "upstream-id");
  assert.equal(preview.models.alias.name, "Demo");
  assert.ok(!("keys" in preview.models.alias));
  assert.doesNotMatch(JSON.stringify(preview), /private-key|secret-value|x-private/);
});

test("模型预览显示脱敏后的上游错误和账号池失败原因", async t => {
  const { base, config, headers } = await fixture(t);
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    if (String(url) === "https://pi.dev/api/models") return Response.json({});
    if (String(url) === "https://preview.example/models") return Response.json({
      error: { message: "密钥无效 private-key secret-value", internal: "hidden" },
    }, { status: 401 });
    if (String(url) === "https://pool.example/models") return new Response("配额不足", { status: 403 });
    return original(url, init);
  };
  const initial = await (await config("get")).json();
  const saved = await (await config("set", { revision: initial.revision, options: { providers: {
    demo: { baseURL: "https://preview.example/", key: "private-key", headers: { "x-private": "secret-value" } },
    pool: { baseURL: "https://pool.example/", key: { keys: ["first-key", "second-key"] } },
  } } })).json();
  const preview = async (providerId: string) => {
    const response = await fetch(base + "api/provider/models", {
      method: "POST", headers, body: JSON.stringify({ revision: saved.revision, providerId }),
    });
    assert.equal(response.status, 502);
    return (await response.json()).error;
  };
  const message = await preview("demo");
  assert.match(message, /HTTP 401.*密钥无效/);
  assert.doesNotMatch(message, /private-key|secret-value|hidden/);
  assert.match(await preview("pool"), /HTTP 403.*配额不足/);
});

test("pool member overview refresh and checkin use independent saved credentials", async t => {
  const { base, config, headers } = await fixture(t);
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    const token = String(req.headers.authorization);
    seen.push(token);
    res.setHeader("content-type", "application/json");
    if (token === "wallet-second") {
      res.statusCode = 401;
      return res.end(JSON.stringify({ message: "token expired", echoed: token }));
    }
    res.end(JSON.stringify({ data: { quota: 500000 } }));
  });
  const port = await listen(upstream);
  t.after(() => close(upstream));
  const initial = await (await config("get")).json();
  const saved = await (await config("set", { revision: initial.revision, options: { providers: { manual: {
    baseURL: "http://127.0.0.1:" + port + "/v1", models: { m: {} }, balance: "newapi", checkinCron: "0 0 31 2 *",
    checkin: { type: "code", source: 'return { outcome: "done", credit: ctx.credential === "cred-first" ? 1 : 2 };' },
    key: { id: "pool", keys: [{ key: "model-first", cred: "cred-first", balance_key: "wallet-first" },
      { key: "model-second", cred: "cred-second", balance_key: "wallet-second" }] },
  } } } })).json();
  const post = (action: string, body: unknown) => fetch(base + "api/" + action, { method: "POST", headers, body: JSON.stringify(body) });
  const body = { revision: saved.revision, providerId: "manual" };
  const refresh = async (keyId: string) => (await post("usage/refresh", { ...body, keyId })).json();
  assert.equal((await refresh("pool~0")).windows[0].balance, 1);
  const failure = await refresh("pool~1");
  assert.equal(failure.results[0].error.message, "token expired");
  assert.equal(failure.results[0].error.responseContent, '{"message":"token expired","echoed":"[redacted]"}');
  assert.equal((await post("usage/refresh", { ...body, keyId: "pool~2" })).status, 404);
  for (const [keyId, credit] of [["pool~0", 1], ["pool~1", 2]]) {
    const response = await post("checkin/run", { ...body, keyId });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { outcome: "done", credit });
  }
  const overview = await (await post("overview", {})).json();
  assert.deepEqual(overview.accounts.map((account: any) => [account.keyId, account.checkin.result.credit, account.usage.windows[0]?.balance]),
    [["pool~0", 1, 1], ["pool~1", 2, undefined]]);
  assert.doesNotMatch(JSON.stringify(overview), /wallet-first|wallet-second|model-first|model-second|cred-first|cred-second/);
  assert.deepEqual(seen.slice(0, 2), ["wallet-first", "wallet-second"]);
});

test("requests endpoint requires page authorization and exposes the configured retention window", async t => {
  const { base, headers, config } = await fixture(t);
  const initial = await (await config("get")).json();
  const saved = await (await config("set", { revision: initial.revision, options: { providers: { manual: {
    baseURL: "https://example.test/v1", models: ["m"], balance: false, key: "fixture-secret",
  } } } })).json();
  const post = (body: unknown = {}, overrides = {}) => fetch(base + "api/requests", { method: "POST", headers: { ...headers, ...overrides }, body: JSON.stringify(body) });
  assert.equal((await post({ extra: true })).status, 400);
  assert.equal((await post({}, { "X-Page-Token": "expired" })).status, 403);
  assert.equal((await post({}, { Origin: "https://other.example" })).status, 403);
  assert.equal((await post({}, { "Content-Type": "text/plain" })).status, 415);
  assert.deepEqual(await (await post()).json(), { requests: [], retentionHours: 1 });
  await config("set", { revision: saved.revision, options: { ...saved.options, requestHistoryHours: 3 } });
  assert.deepEqual(await (await post()).json(), { requests: [], retentionHours: 3 });
  const failure = await post({}, {});
  assert.equal(failure.headers.get("cache-control"), "no-store");
});

test("config export accepts only authorized empty POST and leaves saved state unchanged", async t => {
  const { base, config, headers } = await fixture(t);
  const original = await (await config("get")).json();
  const exportedResponse = await config("export");
  assert.equal(exportedResponse.status, 200);
  assert.equal(exportedResponse.headers.get("cache-control"), "no-store");
  const exported = await exportedResponse.json();
  assert.deepEqual(exported, { options: original.options, revision: original.revision, warnings: [] });
  assert.equal((await config("export", { extra: true })).status, 400);
  assert.equal((await config("export", {}, { "X-Page-Token": "expired" })).status, 403);
  assert.equal((await config("export", {}, { Origin: "https://other.example" })).status, 403);
  assert.equal((await config("export", {}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(`${base}api/config/export`, { headers })).status, 405);
  const huge = request(`${base}api/config/export`, { method: "POST", headers: { ...headers, "Content-Length": String(BODY_LIMIT + 1) } });
  huge.end();
  const [tooLarge] = await once(huge, "response");
  assert.equal(tooLarge.statusCode, 413);
  assert.equal(tooLarge.headers.connection, "close");
  tooLarge.resume();
  assert.deepEqual(await (await config("get")).json(), original);
});

test("private config endpoints enforce page authorization, revision conflicts and saved Telegram bindings", async t => {
  const { base, api, config, headers } = await fixture(t);
  const initialResponse = await config("get");
  assert.equal(initialResponse.status, 200);
  assert.equal(initialResponse.headers.get("cache-control"), "no-store");
  const initial = await initialResponse.json();
  assert.deepEqual(initial.options, { version: 3, providers: {}, telegramAccounts: registry });
  assert.equal(typeof initial.revision, "string");
  assert.equal((await config("get", { extra: true })).status, 400);
  assert.equal((await config("get", {}, { "X-Page-Token": "expired" })).status, 403);
  assert.equal((await config("get", {}, { Origin: "https://other.example" })).status, 403);
  assert.equal((await config("get", {}, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(`${base}api/config/get`, { headers })).status, 405);
  assert.equal((await config("set", { options: {} })).status, 400);
  assert.equal((await fetch(`${base}api/config/set`, { method: "POST", headers, body: "{" })).status, 400);
  const huge = request(`${base}api/config/set`, { method: "POST", headers: { ...headers, "Content-Length": String(BODY_LIMIT + 1) } });
  huge.end();
  const [tooLarge] = await once(huge, "response");
  assert.equal(tooLarge.statusCode, 413);
  tooLarge.resume();
  assert.equal((await fetch(`${base}internal/manifest`, { headers: { "X-Service-Token": headers["X-Page-Token"] } })).status, 403);
  assert.equal((await fetch(`${base}internal/manifest`, { headers: { Origin: "null", "X-Service-Token": "service-token-fixture" } })).status, 403);
  assert.equal((await config("get", {}, { "X-Page-Token": "service-token-fixture" })).status, 403);
  const invalid = await config("set", { revision: initial.revision, options: { providers: { main: { baseURL: "https://example.test/v1" } } } });
  assert.equal(invalid.status, 422);
  assert.deepEqual(await invalid.json(), { error: "配置校验失败，请检查配置" });
  assert.deepEqual(await (await config("get")).json(), initial);
  assert.equal((await api("status")).status, 200);
  const options = { providers: {}, pagePort: 45001 };
  const saves = await Promise.all([config("set", { options, revision: initial.revision }), config("set", { options, revision: initial.revision })]);
  assert.deepEqual(saves.map(response => response.status).sort(), [200, 409]);
  const saved = await saves.find(response => response.ok).json();
  assert.deepEqual(saved.options, { version: 3, providers: {} });
  assert.notEqual(saved.revision, initial.revision);
  assert.deepEqual(await saves.find(response => response.status === 409).json(), { error: "配置已被修改，请复制草稿后刷新页面" });
  assert.equal(saved.registrationChanged, false);
  assert.deepEqual(await (await config("get")).json(), { options: saved.options, revision: saved.revision, cardLayout: initial.cardLayout, overviewRange: initial.overviewRange });
  assert.equal((await api("status")).status, 403);
});

test("independent service publishes an editor and releases its listener and lock on close", async t => {
  const root = await mkdtemp(join(tmpdir(), "independent-page-"));
  const directory = join(root, "private");
  let service: StartedService | undefined;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  service = await startService(directory, 0);
  const base = `http://127.0.0.1:${service.port}/`;
  const firstToken = await pageToken(base);
  const config = await fetch(`${base}api/config/get`, { method: "POST", headers: {
    Origin: new URL(base).origin, "X-Page-Token": firstToken, "Content-Type": "application/json",
  }, body: "{}" });
  assert.deepEqual((await config.json()).options, { version: 3, providers: {} });
  const port = service.port;
  await service.close();
  await service.closed;
  service = await startService(directory, port);
  assert.notEqual(await pageToken(base), firstToken);
});

test("starting a second service reports the active service instead of a raw lock timeout", async t => {
  const root = await mkdtemp(join(tmpdir(), "duplicate-page-service-"));
  let service: StartedService | undefined;
  t.after(async () => { await service?.close(); await rm(root, { recursive: true, force: true }); });
  service = await startService(join(root, "private"), 0);
  await assert.rejects(
    startService(join(root, "private"), 0),
    /服务已在运行或正在启动.*pnpm run service -- --stop/,
  );
});

test("Telegram migrates matching local sessions, exports new logins and restores them after import", async t => {
  const root = await mkdtemp(join(tmpdir(), "telegram-migration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "private");
  await ensurePrivateDirectory(directory);
  const path = join(directory, "options.json");
  const legacy = new TelegramSessions(directory);
  const old = { session: "synthetic-old", userId: "101" };
  const other = { ...binding, apiId: 12346 };
  await legacy.save(binding, old);
  await legacy.save(other, old);
  await writePrivateFile(path, JSON.stringify({ providers: {}, global: { telegramAccounts: registry } }));
  const logins = new TelegramLogins(new TelegramSessions(directory));
  const state = await createServiceState(directory, logins);
  t.after(() => state.close());
  const records = async () => JSON.parse(await readFile(path, "utf8")).telegramAccounts.sessions;
  assert.deepEqual(await records(), { personal: old });
  assert.equal(await legacy.read(binding), null);
  assert.deepEqual(await legacy.read(other), old);

  const saved = { session: "synthetic-new", userId: "9007199254740993" };
  const { api, config } = await fixture(t, async () => ({
    async connect() {},
    async signInUserWithQrCode() { return { className: "User", id: BigInt(saved.userId) }; },
    session: { save: () => saved.session },
    async destroy() {},
  } as unknown as import("teleproto").TelegramClient));
  const draft = await (await config("get")).json();
  const { flowId } = await (await api("start")).json();
  let status;
  for (let i = 0; i < 100; i++) {
    status = await (await api("poll", { flowId })).json();
    if (status.state === "saved") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(status, { state: "saved" });
  assert.deepEqual((await (await config("get")).json()).options.telegramAccounts, registry);
  const result = await (await config("set", { options: draft.options, revision: draft.revision })).json();
  assert.deepEqual(result.options.telegramAccounts, registry);
  const exported = await (await config("export")).json();
  assert.deepEqual(exported.options.telegramAccounts.sessions, { personal: saved });
  await state.save(exported.options, state.current.revision);
  assert.deepEqual(await records(), { personal: saved });
  assert.deepEqual(await logins.status(binding), { state: "saved" });
  await logins.forget(binding);
  assert.equal(await records(), undefined);
  assert.equal((await state.exportOptions()).options.telegramAccounts?.sessions, undefined);
});

test("one active scan per binding and no removal during login", async (t) => {
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<never>();
  const { api } = await fixture(t, async () => { started.resolve(); return pending.promise; });
  const starts = await Promise.all([api("start"), api("start")]);
  assert.deepEqual(starts.map((r) => r.status).sort(), [202, 409]);
  await started.promise;
  assert.equal((await api("forget")).status, 409);
  const { flowId } = await starts.find((r) => r.ok).json();
  assert.equal((await api("password", { flowId, password: "not-yet" })).status, 409);
  assert.deepEqual(await (await api("cancel", { flowId })).json(), { state: "cancelled" });
  pending.reject(new Error("cancelled"));
  assert.deepEqual(await (await api("forget")).json(), { state: "empty" });
});
