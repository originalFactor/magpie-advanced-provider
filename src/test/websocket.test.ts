import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startService, type StartedService } from "../lib/page-service.ts";
import { connectService } from "../lib/service-client.ts";
import { serviceDirectory } from "../lib/service-contract.ts";
import { acceptKey, createFrameDecoder, encodeFrame, type DecodedFrame } from "../lib/websocket-frames.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";
import { createUpstreamWebSocket, WebSocketUnavailableError, type Connection } from "../lib/upstream-websocket.ts";
import { mockHttpProxy } from "./proxy-fixture.ts";

// A minimal RFC 6455 client against a raw `http.createServer` mock upstream
// that accepts upgrades with a configurable handshake policy.
interface MockSocket {
  send(text: string): void;
  socket: import("node:stream").Duplex;
}

interface UpgradeResult {
  status: number;
  body?: string;
  socket?: MockSocket;
  messages: string[];
  waitFor(predicate: (text: string) => boolean): Promise<string>;
}

function upgradeClient(port: number, path: string, headers: Record<string, string>): Promise<UpgradeResult> {
  return new Promise((resolve, reject) => {
    const key = Buffer.from("0123456789abcdef").toString("base64");
    const req = httpRequest({ hostname: "127.0.0.1", port, path, agent: false,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13", ...headers } });
    req.once("upgrade", (res, socket, head) => {
      if (res.statusCode !== 101 || res.headers["sec-websocket-accept"] !== acceptKey(key)) {
        socket.destroy();
        return resolve({ status: res.statusCode ?? 0, messages: [], waitFor: () => Promise.reject(new Error("not upgraded")) });
      }
      const messages: string[] = [];
      const decoder = createFrameDecoder();
      const waiters: { predicate: (text: string) => boolean; resolve: (text: string) => void }[] = [];
      const deliver = (text: string) => {
        messages.push(text);
        for (const waiter of [...waiters]) if (waiter.predicate(text)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(text); }
      };
      const receive = (chunk: Uint8Array) => { for (const frame of decoder.push(chunk)) if (frame.opcode === 0x1) deliver(frame.text); };
      socket.on("data", receive);
      if (head.length) receive(head);
      socket.on("error", () => {});
      socket.once("close", () => socket.destroy());
      resolve({
        status: 101, messages,
        socket: { socket, send(text: string) { if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.from(encodeFrame(text, true))); } },
        waitFor(predicate) {
          const found = messages.find(predicate);
          if (found) return Promise.resolve(found);
          return new Promise((done) => waiters.push({ predicate, resolve: done }));
        },
      });
    });
    req.once("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, body, messages: [], waitFor: () => Promise.reject(new Error("not upgraded")) }));
    });
    req.once("error", reject);
    req.end();
  });
}

interface MockUpstream { port: number; server: Server; handshakes: { url?: string; authorization?: string; headers: IncomingHttpHeaders }[]; frames: Record<string, unknown>[]; httpRequests: string[] }

interface MockOptions {
  respond?: (frame: Record<string, unknown>, socket: MockSocket, index: number, authorization?: string) => void;
  onHttp?: (headers: IncomingHttpHeaders) => void;
  reject?: (key: string) => number | undefined;
  redirect?: number;
  onPong?: (frame: DecodedFrame, socket: MockSocket) => void;
  tls?: boolean;
}

const tlsFixture = { key: readFileSync(new URL("../../test/fixtures/tls-key.pem", import.meta.url)), cert: readFileSync(new URL("../../test/fixtures/tls-cert.pem", import.meta.url)) };

async function mockUpstream(t: test.TestContext, options: MockOptions = {}): Promise<MockUpstream> {
  const handshakes: MockUpstream["handshakes"] = [], frames: Record<string, unknown>[] = [], httpRequests: string[] = [];
  const upgraded = new Set<import("node:stream").Duplex>();
  const handler = async (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => {
    options.onHttp?.(req.headers);
    httpRequests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (req.url?.startsWith("/v1/responses") && body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "http-resp", status: "in_progress" } })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "http-resp", status: "completed", output: [] } })}\n\n`);
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "r", object: "response", status: "completed", output: [] }));
  };
  const server: Server = options.tls ? createHttpsServer(tlsFixture, handler) : createServer(handler);
  server.on("upgrade", (req, socket, head) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    handshakes.push({ url: req.url, authorization: req.headers.authorization, headers: req.headers });
    if (options.redirect && req.url === "/v1/responses") {
      socket.end(`HTTP/1.1 ${options.redirect} Redirect\r\nLocation: /v1/ws-responses\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    const key = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const rejection = options.reject?.(key);
    if (rejection) {
      socket.end(`HTTP/1.1 ${rejection} Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(String(req.headers["sec-websocket-key"]))}\r\n\r\n`);
    const mock: MockSocket = { socket, send(text) { socket.write(Buffer.from(encodeFrame(text, false))); } };
    const decoder = createFrameDecoder();
    socket.on("data", (chunk: Buffer) => {
      for (const decodedFrame of decoder.push(chunk)) {
        if (decodedFrame.opcode === 0x8) { socket.end(Buffer.from([0x88, 0])); continue; }
        if (decodedFrame.opcode === 0xa) { options.onPong?.(decodedFrame, mock); continue; }
        if (decodedFrame.opcode !== 0x1) continue;
        const frame = JSON.parse(decodedFrame.text);
        frames.push(frame);
        if (options.respond) options.respond(frame, mock, frames.length, req.headers.authorization);
        else {
          const id = "resp-" + frames.length;
          mock.send(JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } }));
          mock.send(JSON.stringify({ type: "response.output_text.delta", delta: "hi" }));
          mock.send(JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [] } }));
        }
      }
    });
    socket.on("error", () => {});
    socket.once("close", () => socket.destroy());
    // Only bytes that arrived after the 101 belong to the socket stream; the
    // client's request frame may already sit in `head`.
    if (head.length) socket.emit("data", head);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  t.after(async () => {
    for (const socket of upgraded) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { port: address.port, server, handshakes, frames, httpRequests };
}

// Ensure an accepted downstream mock closes its socket when the test ends.
function shutdown(mock: MockSocket) {
  if (!mock.socket.destroyed) mock.socket.destroy();
}

test("上游 WebSocket 发送 response.create 文本帧并返回 SSE 事件流", async (t) => {
  const upstream = await mockUpstream(t);
  const stateDir = await mkdtemp(join(tmpdir(), "ws-upstream-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"],
    enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  t.after(() => runtime.retire());
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /"type":"response\.completed"/);
  assert.equal(upstream.handshakes.length, 1);
  assert.equal(upstream.handshakes[0].authorization, "Bearer good");
  assert.equal(upstream.frames.length, 1);
  assert.equal(upstream.frames[0].type, "response.create");
  assert.equal(upstream.frames[0].stream, undefined);
  assert.deepEqual(upstream.frames[0].input, [{ role: "user", content: "hi" }]);
});

test("enableWebSocket 缺省或 false 时仍走 HTTP POST 且不发起 WebSocket 握手", async (t) => {
  for (const enableWebSocket of [undefined, false]) {
    const upstream = await mockUpstream(t);
    const stateDir = await mkdtemp(join(tmpdir(), "ws-http-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const runtime = prepareRuntime({ providers: { a: {
      baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"],
      ...(enableWebSocket === undefined ? {} : { enableWebSocket }), protocol: "responses", stateDir,
    } } });
    t.after(() => runtime.retire());
    const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
    }));
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(upstream.handshakes.length, 0, "HTTP path must not open a WebSocket");
    assert.ok(upstream.httpRequests.includes("POST /v1/responses"));
  }
});

test("WebSocket 301/302 重定向后连接并发送请求", async (t) => {
  for (const redirect of [301, 302]) {
    const upstream = await mockUpstream(t, { redirect });
    const stateDir = await mkdtemp(join(tmpdir(), "ws-redirect-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const runtime = prepareRuntime({ providers: { a: {
      baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"],
      enableWebSocket: true, protocol: "responses", stateDir,
    } } });
    t.after(() => runtime.retire());
    const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
    }));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"type":"response\.completed"/);
    assert.deepEqual(upstream.handshakes.map((item) => item.url), ["/v1/responses", "/v1/ws-responses"]);
  }
});

for (const useCodexTls of [false, true]) test(`WebSocket 握手失败后经同一自定义代理回退 HTTP（Codex TLS：${useCodexTls}）`, async (t) => {
  const proxy = await mockHttpProxy(t);
  const upstream = await mockUpstream(t, { tls: useCodexTls, reject: (key) => key === "bad" ? 503 : undefined });
  const stateDir = await mkdtemp(join(tmpdir(), "ws-http-fallback-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `${useCodexTls ? "https" : "http"}://127.0.0.1:${upstream.port}/v1`, key: { id: "pool", keys: ["bad"] },
    useCodexTls, rejectUnauthorized: false,
    proxy: { mode: "custom", url: proxy.url },
    models: ["m"], enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  t.after(() => runtime.retire());
  const response = await runtime.forward("a", "pool", new Request("http://127.0.0.1/internal/providers/a/accounts/pool/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
  }));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /"type":"response\.completed"/);
  assert.deepEqual(upstream.handshakes.map((item) => item.authorization), ["Bearer bad"]);
  assert.equal(proxy.tunnels.length, 2);
  assert.deepEqual(await runtime.capabilities("a"), [], "临时握手故障保留探测能力");
});

test("WebSocket 握手 401 后回退 HTTP", async (t) => {
  const upstream = await mockUpstream(t, { reject: () => 401 });
  const stateDir = await mkdtemp(join(tmpdir(), "ws-401-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "bad",
    models: ["m"], enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  t.after(() => runtime.retire());
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
  }));
  assert.equal(response.status, 200, "failed WebSocket handshake falls back to HTTP");
  assert.match(await response.text(), /"type":"response.completed"/);
  assert.deepEqual(upstream.handshakes.map((item) => item.authorization), ["Bearer bad"]);
});

test("WebSocket 能力跨会话和重启复用，移除后重探测并隔离凭据与地址", async (t) => {
  const upstream = await mockUpstream(t, { reject: key => key === "bad" ? 404 : undefined });
  const other = await mockUpstream(t);
  const stateDir = await mkdtemp(join(tmpdir(), "ws-capabilities-"));
  let runtime: ReturnType<typeof prepareRuntime>;
  const boot = (key = "bad", port = upstream.port) => prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${port}/v1`, key, models: ["m"], enableWebSocket: true, protocol: "responses", stateDir,
  } } });
  runtime = boot();
  t.after(async () => { await runtime.retire(); await rm(stateDir, { recursive: true, force: true }); });
  let session = 0;
  const send = async () => {
    const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "session-id": `session-${++session}` },
      body: JSON.stringify({ model: "m", stream: true, input: "hi" }),
    }));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /response.completed/);
  };
  await send();
  await send();
  await runtime.retire();
  runtime = boot();
  await send();
  assert.equal(upstream.handshakes.length, 1);
  const [record] = await runtime.capabilities("a");
  assert.equal(record.capability, "websocket");
  assert.equal(record.supported, false);
  await runtime.removeCapability("a", record.id);
  await send();
  assert.equal(upstream.handshakes.length, 2);
  await runtime.retire();
  runtime = boot("good");
  await send();
  assert.equal(upstream.handshakes.length, 3);
  assert.deepEqual((await runtime.capabilities("a")).map(item => item.supported), [false]);
  await runtime.retire();
  runtime = boot("bad", other.port);
  await send();
  assert.equal(other.handshakes.length, 1);
});

test("下游服务端升级：错误 token 拒绝，正确 token 101 并回发事件帧", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "ws-service-"));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = parent;
  let service: StartedService | undefined;
  const upstream = await mockUpstream(t);
  let upgraded: MockSocket[] = [];
  t.after(async () => {
    for (const mock of upgraded) shutdown(mock);
    await service?.close();
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    await rm(parent, { recursive: true, force: true });
  });
  service = await startService(serviceDirectory(), 0);
  const connection = JSON.parse(await readFile(join(serviceDirectory(), "service.json"), "utf8"));
  const origin = `http://127.0.0.1:${service.port}`;
  const html = await (await fetch(origin)).text();
  const pageToken = /name="page-token" content="([^"]+)"/.exec(html)![1];
  const get = await fetch(origin + "/api/config/get", { method: "POST", headers: { origin, "content-type": "application/json", "x-page-token": pageToken }, body: "{}" });
  const { options, revision } = await get.json() as { options: Record<string, unknown>; revision: string };
  const saved = await fetch(origin + "/api/config/set", { method: "POST", headers: { origin, "content-type": "application/json", "x-page-token": pageToken },
    body: JSON.stringify({ options: { ...options, providers: { a: { baseURL: `http://127.0.0.1:${upstream.port}/v1`, key: "good", models: ["m"], enableWebSocket: true, protocol: "responses" } } }, revision }) });
  assert.equal(saved.status, 200);
  await connectService(service.port);
  const denied = await upgradeClient(service.port, "/internal/providers/a/accounts/key-1/v1/responses", { "x-service-token": "wrong" });
  assert.equal(denied.status, 403);
  const codexHeaders = {
    originator: "codex_cli_rs", "session-id": "session-1", "thread-id": "thread-1", "x-client-request-id": "request-1",
    "x-codex-beta-features": "responses=experimental", "x-codex-exclude": "output", "x-codex-exclude-stream-fields": "usage",
    "x-codex-turn-metadata": "codex-test-metadata", "x-codex-window-id": "window-1", "user-agent": "Codex Desktop/0.1",
    "x-oai-attestation": "gateway-attestation", "x-openai-actor-authorization": "gateway-only",
  };
  const result = await upgradeClient(service.port, "/internal/providers/a/accounts/key-1/v1/responses", {
    ...codexHeaders, "x-service-token": connection.token, origin: "https://client.invalid", "sec-websocket-protocol": "client-proto",
  });
  assert.equal(result.status, 101);
  upgraded.push(result.socket!);
  t.after(() => result.socket && shutdown(result.socket));
  result.socket!.send(JSON.stringify({ type: "response.create", model: "m", input: "hi" }));
  const completed = await result.waitFor((text) => JSON.parse(text).type === "response.completed");
  assert.equal(JSON.parse(completed).type, "response.completed");
  assert.ok(result.messages.some((text) => JSON.parse(text).type === "response.created"));
  const handshake = upstream.handshakes[0];
  for (const [name, value] of Object.entries(codexHeaders)) assert.equal(handshake.headers[name], value, name);
  assert.equal(handshake.headers.origin, undefined);
  assert.equal(handshake.headers["sec-websocket-protocol"], undefined);
  assert.equal(upstream.frames.length, 1);
  assert.equal(upstream.frames[0].type, "response.create");
  assert.deepEqual(upstream.frames[0].input, [{ role: "user", content: "hi" }]);
});

const created = (id: string) => JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } });
const completed = (id: string) => JSON.stringify({ type: "response.completed", response: { id, status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }] } });

async function wsRuntime(t: test.TestContext, port: number, config: Record<string, unknown> = {}) {
  const stateDir = await mkdtemp(join(tmpdir(), "ws-case-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: `http://127.0.0.1:${port}/v1`, key: "good", models: ["m"], enableWebSocket: true, protocol: "responses", stateDir, ...config,
  } } });
  t.after(() => runtime.retire());
  const post = (body: Record<string, unknown>, headers: Record<string, string> = {}, keyId = "key-1") => runtime.forward("a", keyId, new Request(
    `http://127.0.0.1/internal/providers/a/accounts/${keyId}/v1/responses`,
    { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model: "m", input: "hi", ...body }) }));
  return Object.assign(post, { capabilities: () => runtime.capabilities("a") });
}

test("子代理正文剥离保留协作内容和工具配对，根会话通知不触发换号", async (t) => {
  const upstream = await mockUpstream(t);
  const send = await wsRuntime(t, upstream.port, { stripSubagent: true });
  const notification = { role: "user", content: '<subagent_notification>{"agent_id":"private","status":{"completed":"done"}}</subagent_notification>' };
  const tool = [{ type: "function_call", name: "read", arguments: "{}", call_id: "call_1" },
    { type: "function_call_output", call_id: "call_1", output: "ok" }];
  const input = [{ role: "developer", content: [{ type: "input_text", text: "hint" }, { type: "input_text", text: "rules" }],
    internal_chat_message_metadata_passthrough: { content_item_kinds: ["multi_agent.usage", "model.instructions"] } }, notification, ...tool];
  for (const thread of ["main", "worker"]) {
    const response = await send({ stream: true, client_metadata: { session_id: "main", thread_id: thread },
      input: thread === "main" ? input : [...input, { type: "agent_message", author: "/root", recipient: "/root/worker",
        id: "amsg_private", content: [{ type: "input_text", text: "task" }] }] });
    assert.equal(response.status, 200);
    await response.text();
  }
  const [main, child] = upstream.frames;
  assert.equal(upstream.handshakes[0].headers["session-id"], undefined);
  assert.deepEqual(main.client_metadata, { session_id: "main", thread_id: "main" });
  assert.notEqual(upstream.handshakes[1].headers["session-id"], "main");
  assert.equal(child.prompt_cache_key, upstream.handshakes[1].headers["session-id"]);
  for (const frame of [main, child]) {
    assert.doesNotMatch(JSON.stringify(frame.input), /subagent|multi_agent|hint|private|agent_message|worker/);
    const messages = frame.input as Record<string, unknown>[];
    assert.deepEqual(messages[0].content, [{ type: "input_text", text: "rules" }]);
    assert.match(String(messages[1].content), /done/);
    assert.deepEqual(messages.slice(2, 4), tool);
  }
  assert.deepEqual((child.input as unknown[]).at(-1), { type: "message", role: "user", content: [{ type: "input_text", text: "task" }] });
});

test("Codex IR 补全 Responses 帧身份、指令和默认字段，并区分请求头与正文的轮次元数据", async (t) => {
  const upstream = await mockUpstream(t);
  const send = await wsRuntime(t, upstream.port, { useCodexHeaders: true });
  const response = await send({ stream: true, instructions: "规则", input: "你好", store: true, include: ["file_search_call.results"],
    service_tier: "fast", prompt_cache_key: "custom-cache", client_metadata: {
      originator: "old", session_id: "s", thread_id: "s", extra: "kept", "x-codex-cyber-fallback": "stale",
      "x-codex-turn-metadata": JSON.stringify({ tool_namespaces_info: ["工具"], extra: "附加", window_number: 2 }),
    } });
  assert.equal(response.status, 200);
  await response.text();
  const [frame] = upstream.frames;
  assert.equal(frame.instructions, undefined);
  assert.deepEqual(frame.input, [{ role: "developer", content: "规则" }, { role: "user", content: "你好" }]);
  assert.equal(frame.prompt_cache_key, "custom-cache");
  assert.equal(frame.service_tier, "priority");
  assert.equal(frame.store, false);
  assert.equal(frame.tool_choice, "auto");
  assert.deepEqual(frame.include, ["file_search_call.results", "reasoning.encrypted_content"]);
  const client = frame.client_metadata as Record<string, string>;
  assert.equal(client.extra, "kept");
  assert.equal(client["x-codex-cyber-fallback"], undefined);
  assert.equal(client.originator, "codex_cli_rs");
  assert.equal(client["x-codex-window-id"], "s:2");
  assert.match(client["x-codex-turn-metadata"], /^[ -~]+$/);
  const turn = JSON.parse(client["x-codex-turn-metadata"]);
  assert.ok(turn.installation_id && turn.context_window_id);
  assert.equal(turn.installation_id, client["x-codex-installation-id"]);
  assert.equal(turn.turn_id, client.turn_id);
  assert.equal(turn.extra, "附加");
  assert.deepEqual(turn.tool_namespaces_info, ["工具"]);
  delete turn.tool_namespaces_info;
  assert.deepEqual(JSON.parse(String(upstream.handshakes[0].headers["x-codex-turn-metadata"])), turn);
});

test("剥离子代理特征后，子线程复用自己的 WebSocket，握手和帧都不暴露父会话", async (t) => {
  const upstream = await mockUpstream(t);
  const send = await wsRuntime(t, upstream.port, { stripSubagent: true, gateway: { headers: { mode: "permissive" } } });
  for (const thread of ["child-a", "child-a", "child-b"]) {
    const turn = JSON.stringify({ session_id: "root", thread_id: thread, parent_thread_id: "parent", parent_turn_id: "prior",
      agent_name: "/root/worker/a", turn_trigger: "queue", forked_from_thread_id: "parent",
      subagent_kind: "thread_spawn", thread_source: "subagent", window_id: thread + ":3", turn_id: "current", request_kind: "turn" });
    const response = await send({ stream: true, prompt_cache_key: "root", client_metadata: {
      session_id: "root", thread_id: thread, "x-codex-parent-thread-id": "parent", "x-openai-subagent": "collab_spawn",
      "x-codex-window-id": thread + ":3", "x-codex-turn-metadata": turn, parent_response_id: "prior", root_turn_id: "prior", turn_id: "current",
    } }, { "session-id": "root", "thread-id": thread, "x-openai-subagent": "collab_spawn", "x-codex-parent-thread-id": "parent",
      "x-client-request-id": thread, "x-codex-window-id": thread + ":3", "x-codex-turn-metadata": turn, "x-codex-turn-state": "sticky" });
    assert.equal(response.status, 200);
    await response.text();
  }
  assert.equal(upstream.handshakes.length, 2);
  const ids = upstream.handshakes.map(({ headers }) => {
    const id = headers["session-id"];
    assert.ok(id);
    assert.equal(headers["thread-id"], id);
    assert.equal(headers["x-client-request-id"], id);
    assert.equal(headers["x-codex-window-id"], id + ":3");
    assert.doesNotMatch(JSON.stringify(headers), /subagent|parent|child-|root|sticky|prior/);
    return id;
  });
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(upstream.frames.map(frame => frame.prompt_cache_key), [ids[0], ids[0], ids[1]]);
  for (const frame of upstream.frames) {
    assert.doesNotMatch(JSON.stringify(frame), /subagent|parent|child-|root|prior/);
    const client = frame.client_metadata as Record<string, string>;
    assert.equal(client.thread_id, frame.prompt_cache_key);
    assert.equal(client.session_id, client.thread_id);
    assert.equal(JSON.parse(client["x-codex-turn-metadata"]).turn_id, "current");
  }
});

test("Codex 风格握手与 HTTP 回退共享推理身份，握手专用头只发送一次", async (t) => {
  const requests: IncomingHttpHeaders[] = [];
  const upstream = await mockUpstream(t, { reject: () => 503, onHttp: headers => requests.push(headers) });
  const send = await wsRuntime(t, upstream.port, { useCodexHeaders: true, headers: {
    "User-Agent": "old", originator: "original", "x-client-request-id": "old", "openai-beta": "old", "x-custom": "keep",
  } });
  const response = await send({ stream: true }, { "session-id": "root", "thread-id": "child" });
  await response.text();
  const handshake = upstream.handshakes[0].headers;
  assert.equal(handshake["openai-beta"], "responses_websockets=2026-02-06");
  assert.equal(handshake["x-responsesapi-include-timing-metrics"], "true");
  const [http] = requests;
  assert.equal(http["openai-beta"], undefined);
  assert.equal(http["x-responsesapi-include-timing-metrics"], undefined);
  assert.equal(http.accept, "text/event-stream");
  assert.equal(http["x-codex-turn-metadata"], handshake["x-codex-turn-metadata"]);
  for (const headers of [handshake, http]) {
    assert.equal(headers.authorization, "Bearer good");
    assert.equal(headers["x-custom"], "keep");
    assert.equal(headers.originator, "codex_cli_rs");
    assert.match(headers["user-agent"]!, /^codex_cli_rs\//);
    assert.equal(headers["session-id"], "root");
    assert.equal(headers["x-client-request-id"], "child");
    assert.equal(headers["x-codex-window-id"], "child:0");
    assert.equal(headers["x-codex-exclude"], "tools");
  }
});

test("启用 enableImageReadTool 后，WebSocket 的 response.create 将用户图片放入配对的 view_image 结果", async (t) => {
  const upstream = await mockUpstream(t);
  const send = await wsRuntime(t, upstream.port, { enableImageReadTool: true });
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" };
  const text = { type: "input_text", text: "hi" };
  const response = await send({ stream: true, input: [{ role: "user", content: [text, image] }] });
  assert.equal(response.status, 200);
  await response.text();
  const [frame] = upstream.frames;
  assert.equal(frame.type, "response.create");
  assert.ok(Array.isArray(frame.input));
  const [user, call, result] = frame.input;
  assert.deepEqual(user.content, [text]);
  assert.equal(call.type, "function_call");
  assert.equal(call.name, "view_image");
  assert.ok(call.call_id);
  assert.equal(result.type, "function_call_output");
  assert.equal(result.call_id, call.call_id);
  assert.deepEqual(result.output, [image]);
});

test("上游 ping 收到带掩码且回显负载的 pong，请求继续完成", async (t) => {
  const pongs: DecodedFrame[] = [];
  const upstream = await mockUpstream(t, {
    respond: (_frame, socket) => { socket.socket.write(Buffer.from([0x89, 4, ...Buffer.from("beat")])); },
    onPong: (frame, socket) => { pongs.push(frame); socket.send(created("r1")); socket.send(completed("r1")); },
  });
  const post = await wsRuntime(t, upstream.port);
  const response = await post({ stream: true });
  assert.match(await response.text(), /response\.completed/);
  assert.equal(pongs.length, 1);
  assert.equal(pongs[0].masked, true);
  assert.equal(pongs[0].text, "beat");
});

test("分片消息跨多次 TCP 写入时完整重组", async (t) => {
  const upstream = await mockUpstream(t, { respond: (_frame, socket) => {
    socket.send(created("r1"));
    const done = Buffer.from(completed("r1")), half = done.length >> 1;
    socket.socket.write(Buffer.concat([Buffer.from([0x01, half]), done.subarray(0, half)]));
    setTimeout(() => socket.socket.write(Buffer.concat([Buffer.from([0x80, done.length - half]), done.subarray(half)])), 30);
  } });
  const post = await wsRuntime(t, upstream.port);
  const response = await post({ stream: true });
  assert.match(await response.text(), /"type":"response\.completed"/);
});

test("stream:false 经 WebSocket 返回终止事件中的 JSON 响应对象", async (t) => {
  const upstream = await mockUpstream(t);
  const post = await wsRuntime(t, upstream.port);
  const response = await post({ stream: false });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/);
  const reply = await response.json() as Record<string, unknown>;
  assert.equal(reply.id, "resp-1");
  assert.equal(reply.status, "completed");
  assert.equal(upstream.handshakes.length, 1);
  assert.deepEqual(upstream.httpRequests, []);
});

test("同一会话的连续请求复用同一条 WebSocket，不同会话各自建连", async (t) => {
  const upstream = await mockUpstream(t);
  const post = await wsRuntime(t, upstream.port);
  for (let turn = 0; turn < 3; turn++) await (await post({ stream: true }, { "session-id": "s1" })).text();
  assert.equal(upstream.handshakes.length, 1);
  assert.equal(upstream.frames.length, 3);
  await (await post({ stream: true }, { "session-id": "s2" })).text();
  assert.equal(upstream.handshakes.length, 2);
});

test("并发请求不排队，各自使用独立连接", async (t) => {
  const pending: MockSocket[] = [];
  const upstream = await mockUpstream(t, { respond: (_frame, socket) => {
    pending.push(socket);
    if (pending.length === 2) for (const [index, item] of pending.entries()) { item.send(created(`r${index}`)); item.send(completed(`r${index}`)); }
  } });
  const post = await wsRuntime(t, upstream.port);
  const replies = await Promise.all([post({ stream: true }), post({ stream: true })]);
  for (const reply of replies) assert.match(await reply.text(), /response\.completed/);
  assert.equal(upstream.handshakes.length, 2);
});

test("首事件 error(429) 按 key 池切换 key 重试，仍走 WebSocket", async (t) => {
  const upstream = await mockUpstream(t, { respond: (_frame, socket, index, authorization) => {
    if (authorization === "Bearer k1") { socket.send(JSON.stringify({ type: "error", status: 429, error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "slow down" } })); return; }
    socket.send(created(`r${index}`)); socket.send(completed(`r${index}`));
  } });
  const post = await wsRuntime(t, upstream.port, { key: { id: "pool", keys: ["k1", "k2"] }, retry: { initialDelayMs: 0 } });
  const response = await post({ stream: true }, {}, "pool");
  assert.equal(response.status, 200);
  assert.match(await response.text(), /response\.completed/);
  assert.deepEqual(upstream.handshakes.map((item) => item.authorization), ["Bearer k1", "Bearer k2"]);
  assert.deepEqual(upstream.httpRequests, []);
});

test("首事件 error(5xx) 按 maxRetries 在原连接上重试", async (t) => {
  const upstream = await mockUpstream(t, { respond: (_frame, socket, index) => {
    if (index === 1) { socket.send(JSON.stringify({ type: "error", error: { type: "server_error", message: "boom" } })); return; }
    socket.send(created(`r${index}`)); socket.send(completed(`r${index}`));
  } });
  const post = await wsRuntime(t, upstream.port, { retry: { maxRetries: 1, initialDelayMs: 0 } });
  const response = await post({ stream: true });
  assert.match(await response.text(), /response\.completed/);
  assert.equal(upstream.frames.length, 2);
  assert.equal(upstream.handshakes.length, 1);
});

test("首事件 error(400) 不重试，以对应 HTTP 状态返回错误", async (t) => {
  const upstream = await mockUpstream(t, { respond: (_frame, socket) => {
    socket.send(JSON.stringify({ type: "error", status: 400, error: { type: "invalid_request_error", code: "previous_response_not_found", message: "missing" } }));
  } });
  const post = await wsRuntime(t, upstream.port, { retry: { maxRetries: 2, initialDelayMs: 0 } });
  const response = await post({ stream: true });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /previous_response_not_found/);
  assert.deepEqual(await post.capabilities(), []);
  assert.equal(upstream.frames.length, 1);
  assert.deepEqual(upstream.httpRequests, []);
});

test("复用的连接在首事件前断开时换新连接重发", async (t) => {
  const upstream = await mockUpstream(t, { respond: (_frame, socket, index) => {
    if (index === 2) { socket.socket.destroy(); return; }
    socket.send(created(`r${index}`)); socket.send(completed(`r${index}`));
  } });
  const post = await wsRuntime(t, upstream.port);
  await (await post({ stream: true })).text();
  const response = await post({ stream: true });
  assert.match(await response.text(), /"id":"r3"/);
  assert.equal(upstream.handshakes.length, 2);
  assert.deepEqual(upstream.httpRequests, []);
});

test("首事件前断开后跨会话直接走 HTTP，TTL 到期由下一次请求恢复 WebSocket", async (t) => {
  const upstream = await mockUpstream(t, { respond: (_frame, socket, index) => {
    if (index === 1) return socket.socket.destroy();
    socket.send(completed("ws-ok"));
  } });
  const post = await wsRuntime(t, upstream.port);
  const send = async (session: string) => (await post({ stream: true }, { "session-id": session })).text();
  assert.match(await send("a"), /http-resp/);
  const [failure] = await post.capabilities();
  assert.equal(failure.supported, false);
  assert.equal(failure.expiresAt - failure.checkedAt, 60_000);
  let now = failure.expiresAt - 1;
  t.mock.method(Date, "now", () => now);
  assert.match(await send("b"), /http-resp/);
  assert.deepEqual(await post.capabilities(), [failure]);
  now++;
  assert.deepEqual(await post.capabilities(), []);
  assert.equal(upstream.handshakes.length, 1);
  assert.match(await send("c"), /ws-ok/);
  assert.equal(upstream.handshakes.length, 2);
  assert.deepEqual(await post.capabilities(), []);
});

test("握手失败后进入冷却期，期间直接走 HTTP 不再握手", async (t) => {
  const upstream = await mockUpstream(t, { reject: () => 503 });
  const post = await wsRuntime(t, upstream.port);
  for (let turn = 0; turn < 2; turn++) assert.match(await (await post({ stream: true })).text(), /http-resp/);
  assert.equal(upstream.handshakes.length, 1);
  assert.deepEqual(upstream.httpRequests, ["POST /v1/responses", "POST /v1/responses"]);
});

test("客户端中途取消后连接关闭且不回池", async (t) => {
  const closed: number[] = [];
  const upstream = await mockUpstream(t, { respond: (_frame, socket, index) => {
    socket.socket.once("close", () => closed.push(index));
    socket.send(created(`r${index}`));
    if (index > 1) socket.send(completed(`r${index}`));
  } });
  const post = await wsRuntime(t, upstream.port);
  const first = await post({ stream: true });
  const reader = first.body!.getReader();
  await reader.read();
  await reader.cancel();
  await (await post({ stream: true })).text();
  assert.equal(upstream.handshakes.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(closed, [1]);
});

test("握手超时抛出 WebSocketUnavailableError", async (t) => {
  const server = createServer();
  const held: import("node:stream").Duplex[] = [];
  server.on("upgrade", (_req, socket) => { held.push(socket); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { for (const socket of held) socket.destroy(); server.close(); });
  const webSocket = createUpstreamWebSocket({ handshakeTimeoutMs: 100 });
  t.after(() => webSocket.close());
  await assert.rejects(webSocket.fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/responses`,
    { method: "POST", headers: {}, body: JSON.stringify({ model: "m" }) }),
  (error: unknown) => error instanceof WebSocketUnavailableError && /timed out/.test(error.message));
});

for (const useCodexTls of [false, true]) test(`自签证书上游在 rejectUnauthorized:false 时走 wss（Codex TLS：${useCodexTls}）`, async (t) => {
  const upstream = await mockUpstream(t, { tls: true });
  const post = await wsRuntime(t, upstream.port, { baseURL: `https://127.0.0.1:${upstream.port}/v1`, rejectUnauthorized: false, useCodexTls });
  assert.match(await (await post({ stream: true })).text(), /"id":"resp-1"/);
  assert.equal(upstream.handshakes.length, 1);
  assert.deepEqual(upstream.httpRequests, []);
});

for (const useCodexTls of [false, true]) test(`HTTPS_PROXY 经 CONNECT 隧道建立 wss，NO_PROXY 命中时直连（Codex TLS：${useCodexTls}）`, async (t) => {
  const upstream = await mockUpstream(t, { tls: true });
  const tunnels: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (req, client, head) => {
    tunnels.push(req.url ?? "");
    const [host, port] = (req.url ?? "").split(":");
    const target = netConnect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) target.write(head);
      target.pipe(client); client.pipe(target);
    });
    target.on("error", () => client.destroy());
    client.on("error", () => target.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const proxyURL = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
  const target = `https://127.0.0.1:${upstream.port}/v1/responses`;
  const send = async (env: Record<string, string>) => {
    const webSocket = createUpstreamWebSocket({ env, useCodexTls });
    t.after(() => webSocket.close());
    const response = await webSocket.fetch(target, { method: "POST", headers: { authorization: "Bearer good" },
      body: JSON.stringify({ model: "m", stream: true }), tls: { rejectUnauthorized: false } });
    return response.text();
  };
  assert.match(await send({ HTTPS_PROXY: proxyURL }), /response\.completed/);
  assert.deepEqual(tunnels, [`127.0.0.1:${upstream.port}`]);
  assert.match(await send({ HTTPS_PROXY: proxyURL, NO_PROXY: "127.0.0.1" }), /response\.completed/);
  assert.equal(tunnels.length, 1);
  assert.equal(upstream.handshakes.length, 2);
});

for (const useCodexTls of [false, true]) test(`供应商自定义代理覆盖环境绕过规则并隔离直连 WSS（Codex TLS：${useCodexTls}）`, async t => {
  const proxy = await mockHttpProxy(t);
  const upstream = await mockUpstream(t, { tls: true });
  const send = async (mode: "custom" | "direct") => {
    const post = await wsRuntime(t, upstream.port, { baseURL: `https://127.0.0.1:${upstream.port}/v1`,
      proxy: { mode, url: proxy.url.replace("http://", "http://user:password@") }, rejectUnauthorized: false, useCodexTls });
    return (await post({ stream: true })).text();
  };
  assert.match(await send("custom"), /response.completed/);
  assert.equal(proxy.tunnels.length, 1);
  assert.equal(proxy.tunnels[0].auth, "Basic " + Buffer.from("user:password").toString("base64"));
  assert.match(await send("direct"), /response.completed/);
  assert.equal(proxy.tunnels.length, 1);
  assert.equal(upstream.handshakes.length, 2);
});

test("原生压缩的 compaction_trigger 与随后的推理都走 WebSocket", async (t) => {
  const upstream = await mockUpstream(t, { respond: (frame, socket, index) => {
    const input = frame.input as Record<string, unknown>[];
    if (input.at(-1)?.type === "compaction_trigger") {
      socket.send(JSON.stringify({ type: "response.completed", response: { id: `cmp-${index}`, status: "completed",
        output: [{ type: "compaction", id: "cmp", encrypted_content: "sealed" }] } }));
      return;
    }
    socket.send(created(`r${index}`)); socket.send(completed(`r${index}`));
  } });
  const post = await wsRuntime(t, upstream.port, { maxMessages: 4 });
  const history = Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` }));
  const response = await post({ stream: true, input: history });
  assert.match(await response.text(), /response\.completed/);
  assert.equal((upstream.frames[0].input as Record<string, unknown>[]).at(-1)?.type, "compaction_trigger");
  assert.ok((upstream.frames[1].input as Record<string, unknown>[]).some((item) => item.type === "compaction"));
  assert.deepEqual(upstream.httpRequests, []);
});

test("上游 WebSocket 流式响应按字节施加背压并限制缓冲", async (t) => {
  const connections: { connection: Connection; counts: { pause: number; resume: number; close: number } }[] = [];
  const upstream = createUpstreamWebSocket({
    openSocket: async () => {
      let listener: Connection["listener"], open = true;
      const counts = { pause: 0, resume: 0, close: 0 };
      const connection: Connection = {
        get open() { return open; }, createdAt: Date.now(),
        get listener() { return listener; }, set listener(value) { listener = value; },
        pause() { counts.pause++; }, resume() { counts.resume++; },
        send() {
          queueMicrotask(() => listener?.message(JSON.stringify({ type: "response.created", response: { id: "r", status: "in_progress" } })));
          return true;
        },
        close() { counts.close++; open = false; listener?.closed(); },
      };
      connections.push({ connection, counts });
      return connection;
    },
  });
  t.after(() => upstream.close());
  const request = (authorization: string) => upstream.fetch("https://ws.test/v1/responses", {
    method: "POST", headers: { authorization }, body: JSON.stringify({ model: "m", stream: true }),
  });
  const response = await request("Bearer backpressure");
  const connection = connections[0]!;
  const listener = connection.connection.listener!;
  for (let index = 0; index < 300; index++) listener.message(JSON.stringify({ type: "response.output_text.delta", delta: "a".repeat(2048) }));
  assert.ok(connection.counts.pause >= 1);
  assert.equal(connection.counts.close, 0);
  listener.message(JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed" } }));
  const text = await response.text();
  assert.equal((text.match(/event: response\.output_text\.delta/g) ?? []).length, 300);
  assert.match(text, /response\.completed/);
  assert.ok(connection.counts.resume >= 1);

  const overflow = await request("Bearer overflow");
  connections[1]!.connection.listener!.message(JSON.stringify({ type: "response.output_text.delta", delta: "x".repeat(5 * 1024 * 1024) }));
  await assert.rejects(overflow.text(), /size limit/);
});

test("上游 WebSocket 空闲连接按通道和总数回收", async (t) => {
  let opened = 0;
  const closed: boolean[] = [];
  const upstream = createUpstreamWebSocket({
    openSocket: async () => {
      const index = opened++;
      let listener: Connection["listener"], open = true;
      closed[index] = false;
      const connection: Connection = {
        get open() { return open; }, createdAt: Date.now(),
        get listener() { return listener; }, set listener(value) { listener = value; },
        pause() {}, resume() {},
        send() {
          queueMicrotask(() => {
            listener?.message(JSON.stringify({ type: "response.created", response: { id: "r", status: "in_progress" } }));
            listener?.message(JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed" } }));
          });
          return true;
        },
        close() { open = false; closed[index] = true; listener?.closed(); },
      };
      return connection;
    },
  });
  t.after(() => upstream.close());
  const request = () => upstream.fetch("https://ws.test/v1/responses", {
    method: "POST", headers: { authorization: "Bearer pooled" }, body: JSON.stringify({ model: "m", stream: true }),
  });
  const responses = await Promise.all([request(), request(), request()]);
  await Promise.all(responses.map((response) => response.text()));
  assert.equal(opened, 3);
  assert.deepEqual(closed, [true, false, false]);
  const reused = await request();
  await reused.text();
  assert.equal(opened, 3);
});

test("上游终态帧与关闭帧同块到达时仍完成响应", async (t) => {
  const upstream = await mockUpstream(t, {
    respond: (_frame, socket) => {
      socket.socket.write(Buffer.concat([
        Buffer.from(encodeFrame(created("r1"), false)),
        Buffer.from(encodeFrame(completed("r1"), false)),
        Buffer.from([0x88, 0]),
      ]));
    },
  });
  const post = await wsRuntime(t, upstream.port);
  const response = await post({ stream: true });
  const text = await response.text();
  assert.match(text, /event: response\.created/);
  assert.match(text, /event: response\.completed/);
});
