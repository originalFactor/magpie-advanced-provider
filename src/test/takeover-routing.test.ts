import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeHooks, retireRuntime } from "./runtime-fixture.ts";
import { prepareRuntime, type ProviderOptions } from "../lib/provider-runtime.ts";

const original = globalThis.fetch;
const originalState = process.env.XDG_STATE_HOME;

async function withMock(t: test.TestContext, handler: typeof fetch) {
  const directory = await mkdtemp(join(tmpdir(), "takeover-routing-"));
  const previous = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = directory;
  globalThis.fetch = handler;
  t.after(async () => {
    globalThis.fetch = original;
    if (previous === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

async function host(options: ProviderOptions) {
  const hooks = await runtimeHooks(0, { client: { auth: { set: async () => {} } } }, options);
  const cfg: Record<string, any> = {};
  await hooks.config(cfg);
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "advanced-provider:takeover:takeover", metadata: { autocompact: { keyId: "takeover" } } }));
  return { hooks, cfg, loader };
}

function options(overrides: ProviderOptions = {}): ProviderOptions {
  return {
    takeoverRouting: { enabled: true, order: ["a", "b"], metadata: { coder: { protocol: "responses", name: "Coder", tool_call: true } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "key-a", models: { coder: { id: "a-real" } } },
      b: { protocol: "responses", baseURL: "https://b.example/v1", key: "key-b", models: { coder: { id: "b-real" } } },
    },
    ...overrides,
  };
}

test("接管只注册一个供应商，公开模型从所有上游推导并应用元数据覆盖", async (t) => {
  await withMock(t, async () => new Response("unused", { status: 500 }));
  const runtimeOptions = options({
    takeoverRouting: { enabled: true, provider: { name: "统一入口" }, metadata: { coder: { protocol: "chat", name: "Coder override" } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" }, onlyA: {} } },
      b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" }, onlyB: {} } },
    },
  });
  const { cfg, hooks, loader } = await host(runtimeOptions);
  assert.deepEqual(Object.keys(cfg.provider), ["advanced-provider"]);
  assert.equal(cfg.provider["advanced-provider"].name, "统一入口");
  assert.deepEqual(Object.keys(cfg.provider["advanced-provider"].models).sort(), ["coder", "onlyA", "onlyB"]);
  assert.equal(cfg.provider["advanced-provider"].models.coder.name, "Coder override");
  assert.equal(cfg.provider["advanced-provider"].models.coder.provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(cfg.provider["advanced-provider"].models.coder.id, undefined);
  assert.equal(await (await loader.fetch(loader.baseURL + "/models", { method: "GET" })).json().then((body: any) => body.data.length), 3);
  const models = await hooks.provider.models({ models: cfg.provider["advanced-provider"].models });
  assert.deepEqual(Object.keys(models).sort(), ["coder", "onlyA", "onlyB"]);
  await retireRuntime(runtimeOptions);
});

test("分供应商路由隔离同名模型、保留上游别名并限制失败回退范围", async (t) => {
  const calls: string[][] = [];
  await withMock(t, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "coder" }, { id: "org/model" }] });
    const body = JSON.parse(String(init?.body));
    const key = new Headers(init?.headers).get("authorization")!;
    calls.push([url.host, key, body.model]);
    if (url.host === "a.example" || key === "Bearer b1") return Response.json({ error: { message: "down" } }, { status: 503 });
    return Response.json({ id: "r", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  });
  const runtimeOptions = options({
    takeoverRouting: { enabled: true, perProvider: true, order: ["b", "a"],
      metadata: { coder: { name: "共享" }, "b/coder": { name: "乙模型" } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
      b: { protocol: "responses", baseURL: "https://b.example/v1", key: { id: "pool", keys: ["b1", "b2"] } },
    },
  });
  t.after(() => retireRuntime(runtimeOptions));
  const { cfg, loader } = await host(runtimeOptions);
  const models = cfg.provider["advanced-provider"].models;
  assert.deepEqual(Object.keys(models), ["a/coder", "b/coder", "b/org/model"]);
  assert.notEqual(models["a/coder"].name, "共享");
  assert.equal(models["b/coder"].name, "乙模型");
  const send = (model: string, stream = false, previous_response_id?: string) => loader.fetch(loader.baseURL + "/responses", {
    method: "POST", headers: { "content-type": "application/json", "session-id": "per-provider" },
    body: JSON.stringify({ model, input: "hello", stream, previous_response_id }),
  });
  const unknown = await send("coder");
  assert.equal((await unknown.json()).error.code, "model_not_found");
  const failed = await send("a/coder");
  assert.equal((await failed.json()).error.code, "upstream_failed");
  assert.deepEqual(calls, [["a.example", "Bearer ka", "a-real"]]);
  calls.length = 0;
  const result = await (await send("b/coder")).json();
  assert.equal(result.model, "b/coder");
  const mismatch = await send("a/coder", false, result.id);
  assert.equal((await mismatch.json()).error.code, "previous_response_model_mismatch");
  assert.match(await (await send("b/coder", true)).text(), /"model":"b\/coder"/);
  assert.deepEqual(calls, [["b.example", "Bearer b1", "coder"], ["b.example", "Bearer b2", "coder"], ["b.example", "Bearer b2", "coder"]]);
  const nested = await send("b/org/model");
  assert.equal((await nested.json()).model, "b/org/model");
  assert.equal(calls.at(-1)?.[2], "org/model");
});

test("首选 key 精确到池中的单把密钥，失败后回退并在成功后改绑", async (t) => {
  const calls: string[] = [];
  let failFirst = true;
  await withMock(t, async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const key = headers.get("authorization");
    if (!url.startsWith("https://a.example/")) return Response.json({ error: { message: "only a" } }, { status: 503 });
    calls.push(key ?? "");
    if (failFirst && key === "Bearer pool-1") return Response.json({ error: { message: "try another" } }, { status: 503 });
    failFirst = false;
    return Response.json({ id: "r", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ providers: { a: { protocol: "responses", baseURL: "https://a.example/v1", key: { id: "pool", keys: ["pool-1", "pool-2"] }, models: { coder: { id: "a-real" } } } } });
  const { loader } = await host(runtimeOptions);
  const send = () => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json", "session-id": "sticky-session" },
    body: JSON.stringify({ model: "coder", input: "hi", stream: false }) });
  const first = await send();
  assert.equal(first.status, 200);
  await first.text();
  assert.deepEqual(calls, ["Bearer pool-1", "Bearer pool-2"]);
  calls.length = 0;
  const second = await send();
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(calls, ["Bearer pool-2"], "下一轮优先使用上次成功的精确 key");
  await retireRuntime(runtimeOptions);
});

test("跨协议请求改写模型 ID 并把响应转换回公开协议", async (t) => {
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" };
  const seen: { url: string; body: any }[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    seen.push({ url, body });
    if (url.startsWith("https://a.example/")) return Response.json({ error: { message: "down" } }, { status: 502 });
    assert.equal(url, "https://b.example/v1/messages");
    assert.equal(body.model, "b-real");
    return Response.json({ id: "m", type: "message", role: "assistant", model: "b-real",
      content: [{ type: "text", text: "from anthropic" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", enableImageReadTool: true, models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const input = [{ role: "user", content: [{ type: "input_text", text: "hello" }, image] }];
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "coder", input, stream: false }) });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.model, "coder");
  assert.equal(body.output[0].content[0].text, "from anthropic");
  assert.equal(body.usage.total_tokens, 5);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0].body.input[0].content, input[0].content);
  const [user, assistant, result] = seen[1].body.messages;
  assert.deepEqual(user.content, [{ type: "text", text: "hello" }]);
  const [call] = assistant.content;
  assert.equal(assistant.role, "assistant");
  assert.equal(call.type, "tool_use");
  assert.equal(call.name, "view_image");
  assert.ok(call.id);
  assert.equal(result.role, "user");
  assert.deepEqual(result.content, [{ type: "tool_result", tool_use_id: call.id, content: [
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ] }]);
  await retireRuntime(runtimeOptions);
});

test("Responses 转 Chat 前清理相邻助手消息中的轮换和压缩提示，保留正文", async (t) => {
  const messages: unknown[] = [];
  await withMock(t, async (_, init) => {
    messages.push(...JSON.parse(String(init?.body)).messages);
    return Response.json({ choices: [{ message: { role: "assistant", content: "完成" }, finish_reason: "stop" }] });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "chat", baseURL: "https://a.example/v1", key: "ka", models: ["coder"] },
  } });
  const { loader } = await host(runtimeOptions);
  const input = [
    { role: "user", content: "开始" },
    { role: "assistant", content: "前文" },
    { role: "assistant", content: "会话 ID 已轮换。\n\n上下文已摘要到 2 条消息。\n\n后文" },
    { role: "user", content: "继续" },
  ];
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "coder", input }) });
  await response.text();
  await retireRuntime(runtimeOptions);
  assert.equal(response.status, 200);
  assert.deepEqual(messages, [input[0], { role: "assistant", content: "前文后文" }, input[3]]);
});

test("流式响应在终态成功后提交会话和 key 绑定", async (t) => {
  let calls = 0;
  await withMock(t, async () => {
    calls++;
    const encoder = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hello" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "hello" }] }], usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: { b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } } } });
  const { loader } = await host(runtimeOptions);
  const send = () => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json", "session-id": "stream-session" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  const first = await send();
  const text = await first.text();
  assert.match(text, /response.output_text.delta/);
  assert.match(text, /hello/);
  assert.equal(calls, 1);
  await send().then((response) => response.text());
  assert.equal(calls, 2);
  await retireRuntime(runtimeOptions);
});

test("previous_response_id 使用公开会话历史而不依赖上游响应 ID", async (t) => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  await withMock(t, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push({ url: String(_input), body });
    return Response.json({ id: `upstream-${bodies.length}`, object: "response", status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text: `reply-${bodies.length}` }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ providers: { a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } } } });
  const { loader } = await host(runtimeOptions);
  const send = (body: unknown) => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const first: any = await (await send({ model: "coder", input: "first", stream: false })).json();
  const second: any = await (await send({ model: "coder", input: "second", previous_response_id: first.id, stream: false })).json();
  assert.equal(second.output[0].content[0].text, "reply-2");
  assert.equal(bodies.length, 2);
  assert.deepEqual((bodies[1].body.input as Record<string, unknown>[]).map((item) => typeof item === "string" ? item : item.role === "user"
    ? (item.content as Record<string, unknown>[])[0].text : (item.content as Record<string, unknown>[])?.[0]?.text),
    ["first", "reply-1", "second"]);
  await retireRuntime(runtimeOptions);
});

test("接管配置校验拒绝非顶层位置、保留 ID 和非法元数据", async (t) => {
  await withMock(t, async () => new Response("", { status: 500 }));
  assert.throws(() => prepareRuntime({ takeoverRouting: { enabled: true }, templates: { t: { takeoverRouting: {} } }, providers: {} }), /只能配置在顶层/);
  assert.throws(() => prepareRuntime({ takeoverRouting: { enabled: true }, providers: { "advanced-provider": { baseURL: "https://a.example/v1", key: "k", models: [] } } }), /保留/);
  assert.throws(() => prepareRuntime({ takeoverRouting: { enabled: true, metadata: { m: { protocol: "bad" } } }, providers: {} }), /protocol/);
  assert.throws(() => prepareRuntime({ takeoverRouting: { enabled: true, metadata: { m: { keys: ["x"] } } }, providers: {} }), /不是支持/);
  assert.doesNotThrow(() => prepareRuntime({ takeoverRouting: { enabled: false }, providers: { "advanced-provider": { baseURL: "https://a.example/v1", key: "k", models: ["m"] } } }));
});

test("流内 mid-response 失败且未配置 retry 时返回最后错误详情", async (t) => {
  const calls: string[] = [];
  await withMock(t, async (input) => {
    const url = String(input);
    calls.push(url);
    const encoder = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`,
      `data: ${JSON.stringify({ type: "error", message: "stream broke" })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  assert.equal(response.status, 502);
  const text = await response.text();
  assert.match(text, /stream broke/);
  assert.doesNotMatch(text, /partial/);
  assert.deepEqual(calls, ["https://a.example/v1/responses", "https://b.example/v1/responses"]);
  await retireRuntime(runtimeOptions);
});

test("流式 mid-response 失败后携带已生成的 assistant 输入重试并只输出完整流", async (t) => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body));
    bodies.push({ url, body });
    const encoder = new TextEncoder();
    if (bodies.length === 1) {
      const chunks = [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.failed", response: { error: { message: "mid broke" } } })}\n\n`,
      ];
      return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "complete" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "r2", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "complete" }] }], usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /response\.completed/);
  assert.match(text, /complete/);
  assert.doesNotMatch(text, /"type":"error"/);
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].url, "https://b.example/v1/responses");
  const secondInput = bodies[1].body.input as Record<string, unknown>[];
  assert.deepEqual(secondInput.map((item) => item.role ?? item.type), ["user", "assistant"]);
  assert.equal((secondInput[1].content as Record<string, unknown>[])[0].text, "partial");
  await retireRuntime(runtimeOptions);
});

test("Anthropic 流式请求连续失败后重试保留两段正文并清理轮换提示", async (t) => {
  const attempts: string[] = [];
  await withMock(t, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    if (!body.stream) return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: "开始" }], stop_reason: "end_turn" });
    const messages: { role: string; content: { text: string }[] }[] = body.messages;
    const parts = messages.filter(message => message.role === "assistant").flatMap(message => message.content);
    attempts.push(parts.map(part => part.text).join(""));
    const events = [
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "片段" + attempts.length } },
      ...(attempts.length < 3 ? [{ type: "error", error: { message: "中断" } }]
        : [{ type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }]),
    ];
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "anthropic", baseURL: "https://a.example/v1", key: "ka", models: ["coder"],
      maxRequests: 1, sessionRotationNotice: true, retry: { maxRetries: 2, initialDelayMs: 0 } },
  } });
  const { loader } = await host(runtimeOptions);
  const send = (stream: boolean) => loader.fetch(loader.baseURL + "/responses", { method: "POST",
    headers: { "content-type": "application/json", "session-id": "retry-notice" }, body: JSON.stringify({ model: "coder", input: "继续", stream }) });
  await (await send(false)).text();
  const text = await (await send(true)).text();
  await retireRuntime(runtimeOptions);
  assert.match(text, /会话 ID 已轮换。/);
  assert.match(text, /片段3/);
  assert.deepEqual(attempts, ["", "片段1", "片段1片段2"]);
});

test("mid-response 后已发出的工具调用转为输入并重试", async (t) => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  await withMock(t, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push({ url: String(_input), body });
    const encoder = new TextEncoder();
    if (bodies.length === 1) {
      const chunks = [
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call-1", name: "lookup", arguments: "" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"q\":" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: "1}" })}\n\n`,
        `data: ${JSON.stringify({ type: "error", message: "mid broke" })}\n\n`,
      ];
      return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "done" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "r2", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "done" }] }], usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } }, retry: { maxRetries: 1, initialDelayMs: 0 } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /response\.completed/);
  assert.equal(bodies.length, 2);
  const input = bodies[1].body.input as Record<string, unknown>[];
  const call = input.find((item) => item.type === "function_call")!;
  assert.deepEqual({ call_id: call.call_id, name: call.name, arguments: call.arguments }, { call_id: "call-1", name: "lookup", arguments: "{\"q\":1}" });
  await retireRuntime(runtimeOptions);
});

test("non-stream 请求上游 SSE mid-response 失败后重试补全并返回 JSON", async (t) => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  await withMock(t, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push({ url: String(_input), body });
    const encoder = new TextEncoder();
    if (bodies.length === 1) {
      const chunks = [
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`,
        `data: ${JSON.stringify({ type: "response.failed", response: { error: { message: "upstream failed midstream" } } })}\n\n`,
      ];
      return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "complete" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.completed", response: { id: "r2", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "complete" }] }], usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi", stream: false }) });
  assert.equal(response.status, 200);
  const body: any = await response.json();
  assert.equal(body.output[0].content[0].text, "complete");
  assert.equal(bodies.length, 2);
  const retryInput = bodies[1].body.input as Record<string, unknown>[];
  assert.equal(retryInput[1].role, "assistant");
  assert.equal((retryInput[1].content as Record<string, unknown>[])[0].text, "partial");
  await retireRuntime(runtimeOptions);
});

test("无法恢复时返回最后错误的详细状态与 message", async (t) => {
  await withMock(t, async (input) => {
    const url = String(input);
    if (url.startsWith("https://a.example/")) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return Response.json({ error: { message: "quota exhausted" } }, { status: 503 });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi", stream: true }) });
  assert.equal(response.status, 503);
  const body: any = await response.json();
  assert.equal(body.error.message, "quota exhausted");
  assert.equal(body.error.code, "upstream_failed");
  await retireRuntime(runtimeOptions);
});

test("接管路由失败记录覆盖 network/http/mid-response 并脱敏", async (t) => {
  const detail = "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch().";
  const directory = await withMock(t, async (input) => {
    const url = String(input);
    if (url.startsWith("https://a.example/")) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(detail), { code: "ECONNRESET" }) });
    if (url.startsWith("https://c.example/")) return Response.json({ error: { message: "quota exhausted secret-key-c" } }, { status: 503 });
    const encoder = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial secret-key-b" })}\n\n`,
      `data: ${JSON.stringify({ type: "response.failed", response: { error: { message: "mid broke secret-key-b" } } })}\n\n`,
    ];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  const historyFile = join(directory, "request-history", "requests.sqlite");
  const runtime = prepareRuntime(options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "secret-key-a", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "secret-key-b", models: { coder: { id: "b-real" } }, retry: { maxRetries: 1, initialDelayMs: 0 } },
    c: { protocol: "responses", baseURL: "https://c.example/v1", key: "secret-key-c", models: { coder: { id: "c-real" } } },
  } }), { requestHistoryFile: historyFile });
  t.after(() => runtime.retire());
  const response = await runtime.forward("advanced-provider", "takeover", new Request("http://127.0.0.1/internal/providers/advanced-provider/accounts/takeover/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ model: "coder", input: "hi", stream: true }),
  }));
  assert.equal(response.status, 503);
  const body: any = await response.json();
  assert.equal(body.error.message, "quota exhausted [REDACTED]");
  const failures = await runtime.failures!();
  const takeover = failures.filter((item) => item.providerId === "advanced-provider");
  const kinds = new Set(takeover.map((item) => item.error));
  for (const kind of ["network_error", "http_error", "sse_error", "upstream_failed"]) assert.ok(kinds.has(kind), `missing ${kind}`);
  for (const failure of takeover) {
    assert.match(failure.accountId, /^(a|b|c)\/key-1:[0-9a-f]+$/);
    assert.equal(failure.method, "POST");
    assert.match(failure.url, /internal\/providers\/advanced-provider\/accounts\/takeover\/v1\/responses$/);
    assert.equal(failure.requestHeaders?.authorization, "[REDACTED]");
  }
  const serialized = JSON.stringify(takeover);
  assert.doesNotMatch(serialized, /secret-key-a|secret-key-b|secret-key-c|client-token/);
  assert.match(serialized, /mid broke \[REDACTED\]/);
  assert.ok(takeover.some((item) => item.error === "upstream_failed" && item.status === 503 && item.responseBody?.includes("quota exhausted")));
  assert.ok(takeover.some((item) => item.error === "sse_error" && item.errorMessage === "mid broke [REDACTED]" && item.responseBody?.includes("response.failed")));
  assert.ok(takeover.some((item) => item.error === "network_error" && item.errorMessage === `ECONNRESET: ${detail}`));
  assert.ok(failures.some((item) => item.providerId === "a" && item.error === "ECONNRESET" && item.errorMessage === `ECONNRESET: ${detail}`));
  await runtime.retire();
});

test("请求无法转换到当前候选协议时跳过并尝试后续候选", async (t) => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json({ id: "r", object: "response", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ providers: {
    a: { protocol: "chat", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "coder", input: "hi", stream: false, reasoning: { effort: "high" } }) });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls.map((call) => call.url), ["https://b.example/v1/responses"]);
  assert.equal(calls[0].body.model, "b-real");
  assert.deepEqual(calls[0].body.reasoning, { effort: "high" });
  await retireRuntime(runtimeOptions);
});

test("公开模型清单包含自动发现结果，发现失败的上游不阻塞其他供应商", async (t) => {
  const calls: string[] = [];
  await withMock(t, async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === "https://auto.example/v1/models") return Response.json({ data: [{ id: "auto-model" }, { id: "shared-model" }] });
    if (url === "https://broken.example/v1/models") return new Response("nope", { status: 500 });
    return Response.json({ data: [] });
  });
  const runtimeOptions = options({
    takeoverRouting: { enabled: true, order: ["broken", "auto", "manual"] },
    providers: {
      broken: { protocol: "responses", baseURL: "https://broken.example/v1", key: "k1" },
      auto: { protocol: "responses", baseURL: "https://auto.example/v1", key: "k2" },
      manual: { protocol: "anthropic", baseURL: "https://manual.example/v1", key: "k3", models: { "shared-model": { id: "claude-x" } } },
    },
  });
  const { cfg } = await host(runtimeOptions);
  assert.deepEqual(Object.keys(cfg.provider["advanced-provider"].models).sort(), ["auto-model", "shared-model"]);
  assert.ok(calls.includes("https://broken.example/v1/models"));
  assert.ok(calls.includes("https://auto.example/v1/models"));
  await retireRuntime(runtimeOptions);
});

test("跨协议工具调用经公开响应引用继续到同一会话", async (t) => {
  const bodies: { url: string; body: Record<string, unknown> }[] = [];
  await withMock(t, async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push({ url: String(_input), body });
    if (bodies.length === 1) return Response.json({ id: "m1", type: "message", role: "assistant", model: "b-real",
      content: [{ type: "tool_use", id: "tool-1", name: "lookup", input: { q: 1 } }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 2 } });
    return Response.json({ id: "m2", type: "message", role: "assistant", model: "b-real",
      content: [{ type: "text", text: "result 42" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 3 } });
  });
  const runtimeOptions = options({
    takeoverRouting: { enabled: true, metadata: { coder: { protocol: "responses" } } },
    providers: { b: { protocol: "anthropic", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } } },
  });
  const { loader } = await host(runtimeOptions);
  const send = (body: unknown) => loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const first: any = await (await send({ model: "coder", input: "run lookup", stream: false })).json();
  const call = first.output.find((item: any) => item.type === "function_call");
  assert.equal(call.name, "lookup");
  assert.equal(call.call_id, "tool-1");
  const second: any = await (await send({ model: "coder", previous_response_id: first.id, stream: false,
    input: [{ type: "function_call_output", call_id: "tool-1", output: "42" }] })).json();
  assert.equal(second.output[0].content[0].text, "result 42");
  assert.equal(bodies.length, 2);
  const messages = bodies[1].body.messages as Record<string, unknown>[];
  assert.deepEqual(messages.map((message) => message.role), ["user", "assistant", "user"]);
  assert.equal((messages[1].content as Record<string, unknown>[])[0].type, "tool_use");
  assert.equal((messages[2].content as Record<string, unknown>[])[0].type, "tool_result");
  assert.equal((messages[2].content as Record<string, unknown>[])[0].tool_use_id, "tool-1");
  await retireRuntime(runtimeOptions);
});

test("接管目录强制刷新期间可用旧路由，失败后保留账号，下一次成功后更新", async t => {
  const slow = Promise.withResolvers<Response>();
  let queries = 0, catalogs = 0;
  await withMock(t, async input => {
    if (String(input).startsWith("https://pi.dev/")) {
      catalogs++;
      return Response.json({});
    }
    queries++;
    if (queries === 2) return slow.promise;
    return Response.json({ data: [{ id: queries === 1 ? "original" : "updated" }] });
  });
  const runtime = prepareRuntime({ takeoverRouting: { enabled: true },
    providers: { a: { baseURL: "https://a.example/v1", key: "mock-key", catalogCacheHours: 7, balance: false } } });
  runtime.activate();
  t.after(() => runtime.retire());
  const registration = async () => Object.keys((await runtime.registration("advanced-provider", new AbortController().signal)).models);
  assert.deepEqual(await registration(), ["original"]);
  const refreshing = runtime.takeoverCatalog!();
  assert.deepEqual(await registration(), ["original"]);
  slow.resolve(new Response(null, { status: 503 }));
  assert.deepEqual(Object.keys(await refreshing), ["original"]);
  assert.deepEqual(Object.keys(await runtime.takeoverCatalog!()), ["updated"]);
  assert.deepEqual(await registration(), ["updated"]);
  assert.equal(queries, 3);
  assert.equal(catalogs, 3);
});
