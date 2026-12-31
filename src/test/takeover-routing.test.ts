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
  const keys = new Map<string, string>();
  const hooks = await runtimeHooks(0, { client: { auth: { set: ({ path, body }) => keys.set(path.id, body.key) } } }, options);
  const cfg: Record<string, any> = {};
  await hooks.config(cfg);
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: keys.get(hooks.auth.provider) }));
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
  assert.deepEqual(cfg.provider["advanced-provider"].models.coder.also, ["@ai-sdk/openai", "@ai-sdk/anthropic"]);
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
    takeoverRouting: { enabled: true, provider: { id: "my-route" }, perProvider: true, order: ["b", "a"],
      metadata: { coder: { name: "共享" }, "b/coder": { name: "乙模型" } } },
    providers: {
      a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
      b: { protocol: "responses", baseURL: "https://b.example/v1", key: { id: "pool", keys: ["b1", "b2"] } },
    },
  });
  t.after(() => retireRuntime(runtimeOptions));
  const { cfg, loader } = await host(runtimeOptions);
  assert.deepEqual(Object.keys(cfg.provider), ["my-route"]);
  const models = cfg.provider["my-route"].models;
  const list = await (await loader.fetch(loader.baseURL + "/models")).json();
  assert.deepEqual(list.data.map((model: { owned_by: string }) => model.owned_by), ["my-route", "my-route", "my-route"]);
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

test("两种路由模式都可混用指定和聚合目标，首项决定声明，重合目标只尝试一次", async t => {
  const calls: string[] = [];
  await withMock(t, async (url, init) => {
    const model = JSON.parse(String(init?.body)).model;
    calls.push(`${new URL(String(url)).host}/${model}`);
    if (model !== "fallback") return Response.json({ error: { message: "down" } }, { status: 503 });
    return Response.json({ id: "r", object: "response", status: "completed", output: [] });
  });
  for (const perProvider of [false, true]) {
    const config = options({ takeoverRouting: { enabled: true, perProvider, metadata: {
      assistant: { targets: ["b/coder", "coder", "a/org/other"], tool_call: false },
      combined: { targets: ["coder"], name: "自定义" },
      missing: { targets: ["none"] },
      [perProvider ? "a/coder" : "coder"]: { targets: ["a/org/other"] },
    } }, providers: {
      a: { baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real", name: "甲" }, "org/other": { id: "fallback", name: "备用" } } },
      b: { protocol: "chat", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real", name: "乙", reasoning: true, limit: { context: 8192 } } } },
    } });
    t.after(() => retireRuntime(config));
    const { cfg, hooks, loader } = await host(config);
    const models = cfg.provider["advanced-provider"].models;
    assert.equal(models.assistant.name, "乙");
    assert.equal(models.assistant.provider.npm, "@ai-sdk/openai-compatible");
    assert.equal(models.assistant.limit.context, 8192);
    assert.equal(models.assistant.reasoning, true);
    assert.equal(models.assistant.tool_call, false);
    assert.equal(models.assistant.targets, undefined);
    assert.equal(models.combined.name, "自定义");
    assert.equal(models.combined.provider.npm, "@ai-sdk/openai");
    assert.equal(models.missing, undefined);
    assert.equal(models[perProvider ? "a/coder" : "coder"].name, "备用");
    assert.equal((await hooks.provider.models({ models })).assistant.name, "乙");
    const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "assistant", input: "hi", stream: false }) });
    assert.equal((await response.json()).model, "assistant");
    assert.deepEqual(calls.splice(0), ["b.example/b-real", "a.example/a-real", "a.example/fallback"]);
  }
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

test("Chat 转 Responses 生成 Codex 身份，候选回退到原生 Chat 时恢复原始请求", async (t) => {
  const calls: { headers: Headers; body: any }[] = [];
  await withMock(t, async (url, init) => {
    if (init?.method !== "POST") return Response.json({ data: [] });
    calls.push({ headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    if (String(url).startsWith("https://a.example/")) return Response.json({ error: { message: "retry" } }, { status: 502 });
    return Response.json({ id: "r", model: "coder", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  const { loader } = await host(options({ providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", useCodexHeaders: true, stripSubagent: true, models: ["coder"] },
    b: { protocol: "chat", baseURL: "https://b.example/v1", key: "kb", models: ["coder"] },
  } }));
  const messages = [{ role: "system", content: "rules" }, { role: "user", content: "hello" }];
  const response = await loader.fetch(loader.baseURL + "/chat/completions", { method: "POST",
    headers: { "session-id": "parent", "thread-id": "child", "x-openai-subagent": "collab_spawn" },
    body: JSON.stringify({ model: "coder", messages, stream: false }) });
  assert.equal(response.status, 200);
  await response.text();
  const [a, b] = calls;
  const id = a.headers.get("session-id");
  assert.ok(id && !["parent", "child"].includes(id));
  assert.equal(a.body.client_metadata.session_id, id);
  assert.equal(a.body.prompt_cache_key, id);
  assert.equal(a.body.input[0].role, "developer");
  assert.equal(a.body.store, false);
  assert.equal(a.body.stream, false);
  assert.equal(b.headers.get("session-id"), "parent");
  assert.equal(b.headers.get("originator"), null);
  assert.equal(b.body.client_metadata, undefined);
  assert.deepEqual(b.body.messages, messages);
});

test("接管路由在跨协议过滤子代理头前识别子线程", async (t) => {
  const seen: Headers[] = [];
  await withMock(t, async (_, init) => {
    if (init?.method === "POST") seen.push(new Headers(init.headers));
    return Response.json({ id: "m", type: "message", role: "assistant", model: "coder",
      content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const { loader } = await host(options({ providers: {
    a: { protocol: "anthropic", baseURL: "https://a.example/v1", key: "ka", stripSubagent: true, models: ["coder"] },
  }, takeoverRouting: { enabled: true, order: ["a"] } }));
  for (const child of [true, true, false]) {
    const response = await loader.fetch(loader.baseURL + "/responses", { method: "POST", headers: {
      "content-type": "application/json", "session-id": "root", "thread-id": "thread",
      ...(child ? { "x-openai-subagent": "collab_spawn" } : {}),
    }, body: JSON.stringify({ model: "coder", input: "hey" }) });
    assert.equal(response.status, 200);
    await response.text();
  }
  const id = seen[0].get("session-id");
  assert.ok(id && id !== "root" && id !== "thread");
  assert.equal(seen[0].get("thread-id"), id);
  assert.equal(seen[0].has("x-openai-subagent"), false);
  assert.equal(seen[1].get("session-id"), id);
  assert.equal(seen[2].get("session-id"), "root");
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
  assert.throws(() => prepareRuntime({ takeoverRouting: { enabled: true }, providers: { "advanced-provider": { baseURL: "https://a.example/v1", key: "k", models: [] } } }), /advanced-provider.*重复/);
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
  const runtime = prepareRuntime(options({ takeoverRouting: { enabled: true, provider: { id: "public-route" } }, providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "secret-key-a", models: { coder: { id: "a-real" } } },
    b: { protocol: "responses", baseURL: "https://b.example/v1", key: "secret-key-b", models: { coder: { id: "b-real" } }, retry: { maxRetries: 1, initialDelayMs: 0 } },
    c: { protocol: "responses", baseURL: "https://c.example/v1", key: "secret-key-c", models: { coder: { id: "c-real" } } },
  } }), { requestHistoryFile: historyFile });
  t.after(() => runtime.retire());
  const response = await runtime.forward("public-route", "takeover", new Request("http://127.0.0.1/internal/providers/public-route/accounts/takeover/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ model: "coder", input: "hi", stream: true }),
  }));
  assert.equal(response.status, 503);
  const body: any = await response.json();
  assert.equal(body.error.message, "quota exhausted [REDACTED]");
  const failures = await runtime.failures!();
  const takeover = failures.filter((item) => item.providerId === "public-route");
  const kinds = new Set(takeover.map((item) => item.error));
  for (const kind of ["network_error", "http_error", "sse_error", "upstream_failed"]) assert.ok(kinds.has(kind), `missing ${kind}`);
  for (const failure of takeover) {
    assert.match(failure.accountId, /^(a|b|c)\/key-1:[0-9a-f]+$/);
    assert.equal(failure.method, "POST");
    assert.match(failure.url, /internal\/providers\/public-route\/accounts\/takeover\/v1\/responses$/);
    assert.equal(failure.inboundHeaders?.authorization, "[REDACTED]");
    assert.equal(JSON.parse(failure.inboundBody!).model, "coder");
    assert.equal(failure.requestHeaders?.authorization, "[REDACTED]");
    assert.equal(JSON.parse(failure.requestBody!).model, failure.accountId[0] + "-real");
    assert.equal(failure.gatewayStatus, 503);
    assert.deepEqual(JSON.parse(failure.gatewayBody!), body);
    if (failure.error === "network_error") assert.equal(failure.responseBody, null);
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
    return Response.json({ id: "c", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const runtimeOptions = options({ takeoverRouting: { enabled: true, order: ["a", "b"], metadata: { coder: { protocol: "chat" } } }, providers: {
    a: { protocol: "responses", baseURL: "https://a.example/v1", key: "ka", models: { coder: { id: "a-real" } } },
    b: { protocol: "chat", baseURL: "https://b.example/v1", key: "kb", models: { coder: { id: "b-real" } } },
  } });
  const { loader } = await host(runtimeOptions);
  const response = await loader.fetch(loader.baseURL + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "coder", messages: [{ role: "user", content: "hi" }], stop: ["end"] }) });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls.map((call) => call.url), ["https://b.example/v1/chat/completions"]);
  assert.equal(calls[0].body.model, "b-real");
  assert.deepEqual(calls[0].body.stop, ["end"]);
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
  const runtime = prepareRuntime({ catalogCacheHours: 7, takeoverRouting: { enabled: true },
    providers: { a: { baseURL: "https://a.example/v1", key: "mock-key", balance: false } } });
  runtime.activate();
  t.after(() => runtime.retire());
  const registration = async () => Object.keys((await runtime.registration("advanced-provider", new AbortController().signal)).models);
  assert.deepEqual(await registration(), ["original"]);
  assert.deepEqual(Object.keys(await runtime.models("advanced-provider", "key-1", new AbortController().signal)), ["original"]);
  assert.equal(queries, 1);
  const refreshing = runtime.takeoverCatalog!();
  assert.deepEqual(await registration(), ["original"]);
  slow.resolve(new Response(null, { status: 503 }));
  assert.deepEqual(Object.keys(await refreshing), ["original"]);
  assert.deepEqual(Object.keys(await runtime.takeoverCatalog!()), ["updated"]);
  assert.deepEqual(await registration(), ["updated"]);
  assert.equal(queries, 3);
  assert.equal(catalogs, 3);
});

test("接管按候选协议独立应用请求头和请求体策略，保留目标凭据", async (t) => {
  const calls: { headers: Headers; body: Record<string, any> }[] = [];
  await withMock(t, async (url, init) => {
    calls.push({ headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    if (String(url).includes("a.example")) return new Response("retry", { status: 503 });
    return Response.json({ id: "c", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  });
  for (const [headers, body] of [["whitelist", "blacklist"], ["blacklist", "whitelist"], ["permissive", "permissive"]] as const) {
    calls.length = 0;
    const config = options();
    config.providers!.b.protocol = "chat";
    config.providers!.a.gateway = { headers: { mode: headers, fields: ["X-Listed"] }, body: { mode: body, fields: ["listed"] } };
    config.providers!.b.gateway = { headers: { mode: headers === "whitelist" ? "permissive" : "blacklist" }, body: { mode: body } };
    const { loader } = await host(config);
    const response = await loader.fetch(loader.baseURL + "/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-listed": "a", "x-other": "b",
        authorization: "Bearer public", cookie: "private", "x-api-key": "private", "anthropic-beta": "wrong" },
      body: JSON.stringify({ model: "coder", input: "hi", listed: false, other: 0, messages: "collision",
        reasoning: { effort: "high" }, max_output_tokens: 10, truncation: "auto" }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(calls.length, 2);
    const [same, cross] = calls;
    assert.equal(same.headers.has("x-listed"), headers !== "blacklist");
    assert.equal(same.headers.has("x-other"), headers !== "whitelist");
    assert.equal(same.body.listed, body === "blacklist" ? undefined : false);
    assert.equal(same.body.other, body === "whitelist" ? undefined : 0);
    assert.equal(same.body.truncation, "auto");
    assert.equal(cross.headers.has("x-listed"), headers === "whitelist");
    assert.equal(cross.headers.has("x-other"), headers === "whitelist");
    assert.equal(cross.headers.get("authorization"), "Bearer key-b");
    for (const name of ["cookie", "x-api-key", "anthropic-beta"]) assert.equal(cross.headers.has(name), false);
    assert.equal(cross.body.listed, body === "permissive" ? false : undefined);
    assert.equal(cross.body.other, body === "permissive" ? 0 : undefined);
    assert.equal(cross.body.model, "b-real");
    assert.ok(Array.isArray(cross.body.messages));
    assert.equal(cross.body.max_completion_tokens, 10);
    assert.equal(cross.body.reasoning_effort, "high");
    for (const name of ["input", "reasoning", "truncation", "max_output_tokens"]) assert.equal(name in cross.body, false);
    await retireRuntime(config);
  }
});

test("独立供应商按入口协议转换，保留账号隔离、模板策略和公开响应引用", async (t) => {
  const seen: { url: string; headers: Headers; body: Record<string, any> }[] = [];
  const directory = await withMock(t, async (url, init) => {
    const body = JSON.parse(String(init?.body));
    seen.push({ url: String(url), headers: new Headers(init?.headers), body });
    return Response.json({ id: "private", type: "message", role: "assistant", model: "real",
      content: [{ type: "text", text: "answer" }], stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 3, cache_read_input_tokens: 8, cache_creation_input_tokens: 2 } });
  });
  const runtime = prepareRuntime({
    defaultTemplate: { gateway: { headers: { mode: "whitelist", fields: ["X-Keep"] }, body: { mode: "blacklist", fields: ["remove"] } } },
    providers: { a: { protocol: "anthropic", key: "fake-secret", baseURL: "https://a.example/v1", stateDir: directory,
      headers: { "x-fixed": "trusted" }, models: { visible: { id: "real" } }, gateway: { body: { mode: "permissive" } } } },
  });
  t.after(() => runtime.retire());
  const send = (suffix: string, body: Record<string, unknown>) => runtime.forward("a", "key-1",
    new Request("http://localhost/internal/providers/a/accounts/key-1/v1/" + suffix, {
      method: "POST", headers: { "content-type": "application/json", "x-keep": "a", "x-drop": "b", "x-fixed": "client" },
      body: JSON.stringify({ model: "visible", custom: false, ...body }),
    }));
  const first = await (await send("responses", { input: "first", max_output_tokens: 30 })).json();
  assert.equal(first.model, "visible");
  assert.match(first.id, /^resp_/);
  assert.equal(first.usage.input_tokens, 14);
  assert.equal(first.usage.input_tokens_details.cached_tokens, 8);
  assert.equal(seen[0].url, "https://a.example/v1/messages");
  assert.equal(seen[0].body.model, "real");
  assert.equal(seen[0].body.max_tokens, 30);
  assert.equal(seen[0].body.custom, false);
  assert.equal(seen[0].headers.get("x-api-key"), "fake-secret");
  assert.equal(seen[0].headers.get("x-fixed"), "trusted");
  assert.equal(seen[0].headers.has("x-keep"), false);
  const second = await send("responses", { input: "next", previous_response_id: first.id });
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(seen[1].body.messages.map((m: any) => m.content[0].text), ["first", "answer", "next"]);
  const direct = await send("messages", { max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
  await direct.text();
  assert.equal(seen[2].headers.get("x-keep"), "a");
  assert.equal(seen[2].headers.has("x-drop"), false);
  assert.equal(seen[2].body.custom, false);
});

test("独立供应商在流式终态保存签名，公开协议仅输出可见推理并能续接", async (t) => {
  const bodies: Record<string, any>[] = [];
  const directory = await withMock(t, async (_, init) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (!body.stream) return Response.json({ type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    const events = [
      { type: "message_start", message: { id: "upstream", role: "assistant", model: "real", usage: { input_tokens: 5 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "visible" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "private-signature" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "answer" } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  });
  const runtime = prepareRuntime({ providers: { a: { protocol: "anthropic", key: "fake", stateDir: directory, baseURL: "https://a.example/v1", models: ["m"] } } });
  t.after(() => runtime.retire());
  const send = (body: Record<string, unknown>) => runtime.forward("a", "key-1", new Request("http://localhost/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", ...body }),
  }));
  const first = await send({ input: "start", stream: true });
  const text = await first.text();
  assert.doesNotMatch(text, /private-signature/);
  assert.match(text, /visible/);
  const terminal = JSON.parse(text.split("\n").filter((line) => line.startsWith("data: ")).at(-1)!.slice(6));
  assert.equal(terminal.response.usage.total_tokens, 17);
  const next = await send({ input: "next", previous_response_id: terminal.response.id });
  assert.equal(next.status, 200);
  await next.text();
  assert.equal(bodies[1].messages[1].content[0].signature, "private-signature");
});

test("独立账号与接管候选先匹配入站协议，再按 Responses、Messages、Chat 选择", async (t) => {
  const calls: string[] = [];
  const directory = await withMock(t, async (url, init) => {
    const headers = new Headers(init?.headers);
    const token = headers.get("x-api-key") ?? headers.get("authorization");
    const path = new URL(String(url)).pathname.slice(4);
    calls.push(path + " " + token);
    if (path === "messages") return Response.json({ type: "message", id: "m", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
    if (path === "chat/completions") return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
    return Response.json({ id: "r", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] });
  });
  for (const enabled of [false, true]) {
    calls.length = 0;
    const runtime = prepareRuntime({ takeoverRouting: { enabled }, providers: { a: {
      baseURL: "https://a.example/v1", stateDir: directory, key: [
        { id: "both", key: "first", protocols: ["chat", "anthropic"] },
        { id: "all", keys: ["pool-member"], protocols: ["chat", "anthropic", "responses"] },
        { id: "two", key: "third", protocols: ["chat", "responses"] },
      ], models: { both: { keys: "both" }, all: { keys: "all" }, two: { keys: "two" } },
    } } });
    try {
      const send = async (model: string, path: string) => {
        const id = enabled ? "advanced-provider" : "a", keyId = enabled ? "takeover" : model;
        const content = path === "responses" ? { input: "hi" } : { messages: [{ role: "user", content: "hi" }], max_tokens: 32 };
        const response = await runtime.forward(id, keyId, new Request(`http://localhost/internal/providers/${id}/accounts/${keyId}/v1/${path}`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, ...content }),
        }));
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.ok(path === "responses" ? result.output : path === "messages" ? result.content : result.choices);
      };
      await send("both", "responses");
      await send("both", "chat/completions");
      await send("all", "messages");
      await send("all", "chat/completions");
      await send("all", "responses");
      await send("two", "messages");
      assert.deepEqual(calls, [
        "messages first", "chat/completions Bearer first", "messages pool-member",
        "chat/completions Bearer pool-member", "responses Bearer pool-member", "responses Bearer third",
      ]);
      if (enabled) {
        const catalog = await runtime.takeoverCatalog!();
        assert.deepEqual(catalog.both.protocols, ["anthropic", "chat"]);
        assert.deepEqual(catalog.all.protocols, ["responses", "anthropic", "chat"]);
        assert.equal(catalog.two.protocol, "responses");
      }
    } finally { await runtime.retire(); }
  }
});

test("接管在同一供应商内切换账号时根据下一账号重新选择协议和认证", async (t) => {
  const calls: string[] = [];
  await withMock(t, async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push([new URL(String(url)).pathname, headers.get("authorization"), headers.get("x-api-key")].join("|"));
    if (calls.length === 1) return new Response("down", { status: 503 });
    return Response.json({ type: "message", id: "m", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
  });
  const config = options({ providers: { a: { baseURL: "https://a.example/v1", key: [
    { key: "one", protocols: ["responses"] }, { key: "two", protocols: ["chat", "anthropic"] },
  ], models: { coder: {} } } } });
  const { loader } = await host(config);
  const response = await loader.fetch(loader.baseURL + "/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "coder", input: "hi" }),
  });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(calls, ["/v1/responses|Bearer one|", "/v1/messages||two"]);
  await retireRuntime(config);
});
