import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionTransport } from "../lib/session-transport.ts";
import { providerSettings, accountHeaders, type ProviderConfig } from "../lib/provider-config.ts";
import type { FetchImpl, JsonObject } from "../lib/types.ts";

type MessageProtocol = "chat" | "anthropic";
type MessageCall = { path: string; headers: IncomingHttpHeaders; body: JsonObject };
type RequestOptions = { key?: string; session?: string; path?: string; signal?: AbortSignal };

function isSummaryRequest(protocol: MessageProtocol, body: JsonObject) {
  const prompt = protocol === "chat" ? body.messages?.[0]?.content : body.system;
  return typeof prompt === "string" && prompt.startsWith("You are an expert context compression engine.");
}

const history = (): JsonObject[] => Array.from({ length: 6 }, (_, i) => [
  { role: "user", content: `question ${i}: ${"keep historical requirements ".repeat(5)}` },
  ...(i === 5 ? [] : [{ role: "assistant", content: `answer ${i}` }]),
]).flat();

function tools(protocol: MessageProtocol, n = 100): JsonObject[] {
  return [{ role: "user", content: "Complete the coding task." }, ...Array.from({ length: n }, (_, i) => protocol === "chat" ? [
    { role: "assistant", content: null, tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `call_${i}`, content: `result ${i}` },
  ] : [
    { role: "assistant", content: [{ type: "tool_use", id: `call_${i}`, name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `call_${i}`, content: `result ${i}` }] },
  ]).flat()];
}

async function fixture(t: test.TestContext, protocol: MessageProtocol, settings: ProviderConfig = {}, fetchImpl?: FetchImpl) {
  const root = await mkdtemp(join(tmpdir(), "magpie-message-test-"));
  const calls: MessageCall[] = [], summaries: MessageCall[] = [], forbidden: MessageCall[] = [];
  const controls = { summary: "ok", summaryText: "Keep the task goal and pending changes.", reject: false, truncate: false };
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : null;
      const row = { path: req.url, headers: { ...req.headers }, body };
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") { res.end(JSON.stringify({ data: [{ id: "test" }] })); return; }
      if (req.url !== (protocol === "chat" ? "/v1/chat/completions" : "/v1/messages")) {
        forbidden.push(row); res.writeHead(500).end("Native Responses endpoints must never be called"); return;
      }
      if (isSummaryRequest(protocol, body)) {
        summaries.push(row);
        if (controls.summary === "error") { res.writeHead(503).end(JSON.stringify({ error: { message: "Summary unavailable" } })); return; }
        const text = controls.summary === "empty" ? "" : controls.summary === "long" ? "x".repeat(20000) : controls.summaryText;
        res.end(JSON.stringify(protocol === "chat" ? { choices: [{ finish_reason: controls.summary === "truncated" ? "length" : "stop", message: { role: "assistant", content: text } }] }
          : { type: "message", content: [{ type: "text", text }], stop_reason: controls.summary === "truncated" ? "max_tokens" : "end_turn" })); return;
      }
      calls.push(row);
      if (controls.reject) { res.writeHead(400).end(JSON.stringify({ error: { message: "Inference rejected" } })); return; }
      const reply = protocol === "chat" ? { id: "chatcmpl-test", object: "chat.completion", model: body.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ACK" } }] }
        : { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "ACK" }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 } };
      if (!body.stream) { res.end(JSON.stringify(reply)); return; }
      res.setHeader("content-type", "text/event-stream");
      const frame = (data: unknown) => `id: retain-this-id\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
      const first = frame(protocol === "chat" ? { id: "chatcmpl-test", choices: [{ index: 0, delta: { content: "ACK" }, finish_reason: null }] }
        : { type: "message_start", message: { ...reply, content: [], stop_reason: null } });
      res.write(first.slice(0, 17)); res.write(first.slice(17));
      if (controls.truncate) { res.end(); return; }
      if (protocol === "chat") res.end(frame({ id: "chatcmpl-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\r\n\r\n");
      else res.end(frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
        + frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ACK" } })
        + frame({ type: "content_block_stop", index: 0 })
        + frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) + frame({ type: "message_stop" }));
    } catch (error) { res.writeHead(500).end(JSON.stringify({ error: { message: error.message } })); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const configured = providerSettings({ protocol, baseURL, models: ["test"], maxMessages: 6, ...settings }, "test");
  let transport = await createSessionTransport(configured.transportOptions, { stateDir: root, fetchImpl });
  const url = configured.transportOptions.providers.test.stateful.url;
  const request = (body: JsonObject | null, { key = "account-key", session = "client-session", path = url, signal }: RequestOptions = {}) => transport.fetch("test", path, {
    method: path.endsWith("/models") ? "GET" : "POST", signal,
    headers: accountHeaders({ "content-type": "application/json", "session-id": session, "user-agent": "Codex test UA" }, key, protocol),
    body: path.endsWith("/models") ? undefined : JSON.stringify({ model: "test", max_tokens: 512, ...body }),
  });
  t.after(async () => { await transport.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  return { calls, summaries, forbidden, controls, request, baseURL, async restart() { await transport.close(); transport = await createSessionTransport(configured.transportOptions, { stateDir: root, fetchImpl }); } };
}

test("chat: empty tool and legacy function results still close their calls", async (t) => {
  const f = await fixture(t, "chat", { maxMessages: 10 });
  const messages = tools("chat", 1);
  messages.at(-1).content = "";
  messages.push({ role: "assistant", content: null, function_call: { name: "read", arguments: "{}" } },
    { role: "function", name: "read", content: " " });
  const response = await f.request({ messages });
  assert.equal(response.status, 200); await response.json();
  assert.deepEqual(f.calls[0].body.messages, messages);
});

test("anthropic: a new instruction alongside tool results takes priority over continuation", async (t) => {
  const f = await fixture(t, "anthropic", { maxMessages: 8, maxRetainedRatio: 0.1, postCompactionInput: true });
  const messages = tools("anthropic", 12);
  messages.at(-1).content.push({ type: "text", text: "请暂停并报告结果。" });
  const response = await f.request({ messages });
  assert.equal(response.status, 200); await response.json();
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.calls[0].body.messages.slice(-2), messages.slice(-2));
  assert.doesNotMatch(JSON.stringify(f.summaries[0].body), /请暂停/);
});

for (const protocol of ["chat", "anthropic"] as const) {
  test(`${protocol}: window prompts preserve existing string and block system instructions`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: 2, contextWindowPrompt: "Window {n}; batch tools ({n})." });
    const prompt = "Window 2; batch tools (2).";
    for (const content of [undefined, "Keep constraints", [{ type: "text", text: "Keep constraints", cache_control: { type: "ephemeral" } }]]) {
      const user = { role: "user", content: "Continue" };
      const messages = protocol === "chat" && content !== undefined ? [{ role: "system", name: "policy", content }, user] : [user];
      const response = await f.request({ messages, ...(protocol === "anthropic" && content !== undefined ? { system: content } : {}) });
      assert.equal(response.status, 200); await response.json();
      const body = f.calls.at(-1).body;
      const expected = Array.isArray(content) ? [...content, { type: "text", text: prompt }] : content ? `${content}\n\n${prompt}` : prompt;
      if (protocol === "chat") {
        assert.deepEqual(body.messages, [{ role: "system", ...(content === undefined ? {} : { name: "policy" }), content: expected }, user]);
      } else {
        assert.deepEqual(body.system, expected); assert.deepEqual(body.messages, messages);
      }
    }
    assert.equal(f.summaries.length, 0);
  });

  test(`${protocol}: oversized summaries carry prior results forward and cache the final boundary`, async (t) => {
    const f = await fixture(t, protocol, { compactionMode: "model", summary: { maxInputChars: 500 } });
    const messages = history();
    const send = async () => {
      const response = await f.request({ messages });
      assert.equal(response.status, 200, await response.text());
    };
    await send();
    const calls = f.summaries.length;
    assert.ok(calls > 1);
    for (const { body } of f.summaries.slice(1)) {
      const part = body.messages.at(-1).content;
      assert.ok(part.length <= 500);
      assert.match(part, /Keep the task goal/);
    }
    messages.at(-1).content = "revised tail";
    await send();
    assert.equal(f.summaries.length, calls);
    assert.equal(f.calls.at(-1).body.messages.at(-1).content, "revised tail");
  });

  test(`${protocol}: replay merges only the cached background into an edited user message`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: 6 });
    const messages = history();
    const send = async () => {
      const response = await f.request({ messages });
      assert.equal(response.status, 200);
      await response.json();
      return f.calls.at(-1).body.messages;
    };
    const first = await send();
    const cut = messages.length - first.length;
    const background = first[0].content.slice(0, -messages[cut].content.length);
    assert.match(background, /Keep the task goal/);
    messages[cut] = { role: "user", content: [{ type: "text", text: "new question" }] };
    const next = await send();
    assert.equal(f.summaries.length, 1);
    assert.deepEqual(next[0].content, [{ type: "text", text: background }, ...messages[cut].content]);
    assert.deepEqual(next.slice(1), messages.slice(cut + 1));
  });

  for (const stream of [false, true]) test(`${protocol}: built-in window prompt does not spend the message budget (stream=${stream})`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: 1, contextWindowPrompt: true });
    const messages = [{ role: "user", content: "Continue" }];
    const response = await f.request({ messages, stream });
    assert.equal(response.status, 200); await response.text();
    const body = f.calls[0].body;
    assert.match(protocol === "chat" ? body.messages[0].content : body.system, /1 条消息/);
    assert.deepEqual(protocol === "chat" ? body.messages.slice(1) : body.messages, messages);
    assert.equal(f.summaries.length, 0);
  });

  test(`${protocol}: window prompt is not summarized or accumulated in cached prefixes`, async (t) => {
    const f = await fixture(t, protocol, { contextWindowPrompt: "Window {n}; batch tools." });
    const messages = history();
    if (protocol === "chat") messages.unshift({ role: "system", content: "Keep constraints" });
    const body = { messages, ...(protocol === "anthropic" ? { system: "Keep constraints" } : {}) };
    const response = await f.request(body); assert.equal(response.status, 200); await response.json();
    assert.equal(f.summaries.length, 1);
    assert.doesNotMatch(JSON.stringify(f.summaries[0].body), /Window 6; batch tools\./);
    await f.restart();
    const replay = await f.request({ ...body, messages: [...messages, { role: "assistant", content: "ACK" }, { role: "user", content: "Continue" }] });
    assert.equal(replay.status, 200); await replay.json();
    assert.equal(f.summaries.length, 1);
    for (const call of f.calls) {
      assert.equal(protocol === "chat" ? call.body.messages[0].content : call.body.system, "Keep constraints\n\nWindow 6; batch tools.");
      assert.doesNotMatch(JSON.stringify(protocol === "chat" ? call.body.messages.slice(1) : call.body.messages), /Window 6; batch tools\./);
    }
  });

  test(`${protocol}: disabled window prompts and unlimited histories leave instructions unchanged`, async (t) => {
    for (const settings of [{}, { contextWindowPrompt: false }, { maxMessages: 0, contextWindowPrompt: true }, { maxMessages: undefined, contextWindowPrompt: "Window {n}" }]) {
      const f = await fixture(t, protocol, settings);
      const messages = [{ role: "user", content: "Continue" }];
      const body = { messages, ...(protocol === "anthropic" ? { system: "Keep constraints" } : {}) };
      const response = await f.request(body); assert.equal(response.status, 200); await response.json();
      assert.deepEqual(f.calls[0].body.messages, messages);
      assert.equal(f.calls[0].body.system, body.system);
    }
  });

  test(`${protocol}: notice is readable while upstream inference is waiting`, async (t) => {
    const { promise: waiting, resolve: release } = Promise.withResolvers<void>();
    const controller = new AbortController();
    const f = await fixture(t, protocol, { compactionNotice: true }, async (url, init) => {
      const body = JSON.parse(init.body as string);
      if (!isSummaryRequest(protocol, body)) await waiting;
      return fetch(url, init);
    });
    try {
      const response = await f.request({ messages: history(), stream: true }, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]),
      });
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let first = "";
      while (!first.includes("上下文已摘要")) {
        const part = await reader.read();
        assert.equal(part.done, false, "The stream ended before the compaction notice");
        first += decoder.decode(part.value, { stream: true });
      }
      assert.doesNotMatch(first, /\[DONE\]|message_stop/);
      assert.equal(f.calls.length, 0);
      release();
      let rest = "";
      for (;;) { const part = await reader.read(); if (part.done) break; rest += decoder.decode(part.value, { stream: true }); }
      assert.match(rest, /ACK/);
      assert.match(rest, protocol === "chat" ? /\[DONE\]/ : /message_stop/);
      assert.equal(f.calls.length, 1);
      if (protocol === "anthropic") {
        assert.doesNotMatch(rest, /message_start/);
        const events = (first + rest).split(/\r?\n/).filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
        const blocks = events.filter((event) => event.type === "content_block_start").map((event) => event.index);
        assert.deepEqual(blocks, blocks.map((_, index) => index));
        assert.equal(events.find((event) => event.delta?.text === "ACK").index, blocks.at(-1));
        assert.match(rest, /"input_tokens":10/);
      }
    } finally { release(); controller.abort(); }
  });

  test(`${protocol}: notice streams retain compaction after rejection or upstream EOF`, async (t) => {
    const f = await fixture(t, protocol, { compactionNotice: true });
    f.controls.reject = true;
    const rejected = await (await f.request({ messages: history(), stream: true })).text();
    const frame = rejected.trim().split(/\r?\n\r?\n/).at(-1);
    assert.match(frame, protocol === "chat" ? /^data: / : /^event: error\ndata: /);
    const { error } = JSON.parse(frame.split("data: ")[1]);
    assert.equal(error.message, "Inference rejected");
    assert.equal(error.status, 400);
    f.controls.reject = false; f.controls.truncate = true;
    const truncated = await (await f.request({ messages: history(), stream: true })).text();
    assert.doesNotMatch(truncated, protocol === "chat" ? /\[DONE\]/ : /message_stop/);
    f.controls.truncate = false;
    await (await f.request({ messages: history() })).json();
    assert.equal(f.summaries.length, 1);
  });

  test(`${protocol}: notice only follows successful compaction, including pack fallback`, async (t) => {
    const f = await fixture(t, protocol, { compactionNotice: true });
    const normal = await f.request({ messages: [{ role: "user", content: "hello" }] });
    assert.equal(normal.status, 200); await normal.json();
    assert.equal(f.calls.length, 1);
    f.controls.summary = "error";
    const packed = await f.request({ messages: history() });
    const reply = await packed.json();
    assert.equal(packed.status, 200);
    assert.equal(protocol === "chat" ? reply.choices[0].message.content : reply.content.map((part) => part.text).join(""), `上下文已打包到 ${f.calls.at(-1).body.messages.length} 条消息。\n\nACK`);
    assert.equal(f.calls.length, 2);
    const opaque = history().map((item) => ({ ...item, content: [{ type: "unknown_opaque", data: "opaque" }] }));
    const failed = await f.request({ messages: opaque });
    assert.equal(failed.status, 422);
    assert.equal((await failed.json()).error.code, "compaction_failed");
    assert.equal(f.calls.length, 2);
  });

  for (const stream of [false, true]) {
    test(`${protocol}: rotation notice stays local with compaction off (stream=${stream})`, async (t) => {
      const f = await fixture(t, protocol, { compactionMode: "off", maxMessages: 1, maxRequests: 1, sessionRotationNotice: true });
      const messages = history().slice(0, 3);
      const first = await f.request({ messages });
      assert.equal(first.status, 200);
      assert.doesNotMatch(await first.text(), /会话 ID 已轮换。/);
      const response = await f.request({ messages, stream });
      assert.equal(response.status, 200);
      let content: string | JsonObject[];
      if (stream) {
        const text = await response.text();
        assert.match(text, protocol === "chat" ? /\[DONE\]/ : /message_stop/);
        const events = text.split(/\r?\n/).filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)));
        content = events.map((event) => protocol === "chat" ? event.choices[0].delta.content : event.delta?.text).join("");
      } else {
        const reply = await response.json();
        content = protocol === "chat" ? reply.choices[0].message.content : reply.content;
      }
      assert.equal(typeof content === "string" ? content : content.map((part) => part.text).join(""), "会话 ID 已轮换。\n\nACK");
      assert.notEqual(f.calls[1].headers["session-id"], f.calls[0].headers["session-id"]);
      assert.deepEqual(f.calls[1].body.messages, messages);
      const next = { role: "user", content: "Continue" };
      const replay = await f.request({ messages: [...messages, { role: "assistant", content }, next] });
      assert.equal(replay.status, 200); await replay.json();
      const clean = typeof content === "string" ? "ACK" : [{ type: "text", text: "ACK" }];
      assert.deepEqual(f.calls[2].body.messages, [...messages, { role: "assistant", content: clean }, next]);
      assert.equal(f.summaries.length, 0);
    });

    test(`${protocol}: compaction notice precedes inference and persists the prefix (stream=${stream})`, async (t) => {
      const f = await fixture(t, protocol, { compactionNotice: true });
      const messages = history();
      const response = await f.request({ messages, stream });
      assert.equal(response.status, 200);
      if (stream) {
        const events = await response.text();
        assert.match(events, /上下文已摘要到 \d+ 条消息。/);
        assert.match(events, protocol === "chat" ? /\[DONE\]/ : /message_stop/);
      } else {
        const reply = await response.json();
        assert.equal(protocol === "chat" ? reply.choices[0].message.content : reply.content.map((part) => part.text).join(""), `上下文已摘要到 ${f.calls.at(-1).body.messages.length} 条消息。\n\nACK`);
      }
      assert.equal(f.calls.length, 1);
      assert.equal(f.summaries.length, 1);
      await f.restart();
      const notice = `上下文已摘要到 ${f.calls[0].body.messages.length} 条消息。\n\n`;
      const next = await f.request({ messages: [...messages, { role: "assistant", content: notice }, { role: "user", content: "continue" }] });
      assert.equal(next.status, 200); await next.json();
      assert.equal(f.summaries.length, 1);
      assert.equal(f.calls.length, 2);
      assert.match(JSON.stringify(f.calls[1].body.messages), /Keep the task goal/);
    });
  }

  test(`${protocol}: summary uses its own protocol, headers and model; replay and restart reuse the prefix`, async (t) => {
    const f = await fixture(t, protocol);
    const messages = history();
    const response = await f.request({ messages, system: "Preserve system", tools: [], temperature: 0.3 });
    assert.equal(response.status, 200); await response.json();
    assert.equal(f.summaries.length, 1); assert.equal(f.forbidden.length, 0);
    const summary = f.summaries[0], call = f.calls[0];
    assert.equal(summary.body.model, "test"); assert.equal(summary.body.max_tokens, 2048);
    assert.equal(summary.headers[protocol === "chat" ? "authorization" : "x-api-key"], protocol === "chat" ? "Bearer account-key" : "account-key");
    assert.equal(summary.headers["user-agent"], "Codex test UA");
    if (protocol === "anthropic") { assert.equal(summary.headers["anthropic-version"], "2023-06-01"); assert.equal(summary.headers.authorization, undefined); }
    assert.match(JSON.stringify(call.body.messages), /Keep the task goal/);
    assert.equal(call.body.system, "Preserve system"); assert.equal(call.body.max_tokens, 512); assert.equal(call.body.temperature, 0.3);
    assert.equal(call.headers["session-id"], "client-session"); assert.equal(call.headers["session-id"], summary.headers["session-id"]);
    await f.restart();
    const replay = await f.request({ messages: [...messages, { role: "assistant", content: "ACK" }, { role: "user", content: "continue" }], system: "Preserve system", tools: [], temperature: 0.3 });
    assert.equal(replay.status, 200); await replay.json();
    assert.equal(f.summaries.length, 1); assert.equal(f.calls.at(-1).headers["session-id"], call.headers["session-id"]);
  });

  test(`${protocol}: summary failure falls back to pack for a 100-batch tool loop`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: 12 }); f.controls.summary = "error";
    const messages = tools(protocol);
    const response = await f.request({ messages }); assert.equal(response.status, 200); await response.json();
    assert.equal(f.summaries.length, 1); assert.equal(f.forbidden.length, 0);
    const packed = f.calls[0].body.messages;
    assert.ok(packed.length <= 12); assert.match(packed[0].content, /original_messages_json/);
    const prefix = JSON.parse(JSON.parse(packed[0].content.split("\n")[1]).historical_context);
    assert.deepEqual([...prefix, ...packed.slice(1)], messages);
  });

  test(`${protocol}: summary errors, truncation and invalid output fall back to explicit text packing`, async (t) => {
    for (const failure of ["error", "truncated", "empty", "long"]) {
      const f = await fixture(t, protocol); f.controls.summary = failure;
      const response = await f.request({ messages: history() }); assert.equal(response.status, 200); await response.json();
      assert.equal(f.summaries.length, 1); assert.match(JSON.stringify(f.calls[0].body.messages), /original_messages_json/);
      assert.equal(f.forbidden.length, 0);
    }
  });

  test(`${protocol}: JSON and SSE keep their protocol; terminal streams publish state`, async (t) => {
    const f = await fixture(t, protocol);
    const response = await f.request({ messages: history(), stream: true });
    assert.equal(response.status, 200);
    const text = await response.text(); assert.match(text, /retain-this-id/);
    assert.match(text, protocol === "chat" ? /\[DONE\]/ : /message_stop/);
    await f.restart(); const next = await f.request({ messages: history() }); await next.json();
    assert.equal(f.summaries.length, 1);
  });

  test(`${protocol}: truncated streams reuse compaction without publishing new session IDs`, async (t) => {
    const f = await fixture(t, protocol); f.controls.truncate = true;
    const response = await f.request({ messages: history(), stream: true });
    assert.doesNotMatch(await response.text(), protocol === "chat" ? /\[DONE\]/ : /message_stop/);
    await f.restart(); f.controls.truncate = false; f.controls.reject = true;
    const rejected = await f.request({ messages: history() }); assert.equal(rejected.status, 400); await rejected.text();
    assert.equal(f.summaries.length, 1);
    f.controls.reject = false;
    const small = await f.request({ messages: [{ role: "user", content: "small retry" }] }); await small.json();
    assert.equal(f.calls.at(-1).headers["session-id"], "client-session");
  });

  test(`${protocol}: encrypted history stays native in same-provider summaries; Responses routes remain blocked`, async (t) => {
    const f = await fixture(t, protocol, { summary: { provider: "test" } });
    const messages = history();
    if (protocol === "anthropic") messages[1].content = [{ type: "thinking", thinking: "Opaque reasoning", signature: "opaque-signature" },
      { type: "redacted_thinking", data: "sealed-reasoning" }, { type: "text", text: "Historical answer." }];
    else messages[1].encrypted_content = "sealed-reasoning";
    const response = await f.request({ messages }); assert.equal(response.status, 200); await response.json();
    assert.deepEqual(f.summaries[0].body.messages.find((item) => item.role === "assistant"), messages[1]);
    assert.equal(f.calls.length, 1);
    assert.doesNotMatch(JSON.stringify(f.calls[0].body.messages), /sealed-reasoning/);
    await f.restart();
    const replay = await f.request({ messages }); assert.equal(replay.status, 200); await replay.json();
    assert.equal(f.summaries.length, 1, "encrypted-history summaries reuse their durable prefix");
    for (const route of ["responses", "responses/compact"]) {
      const disabled = await f.request({ input: [{ type: "compaction_trigger" }] }, { path: f.baseURL + "/" + route });
      assert.equal(disabled.status, 400); await disabled.json();
    }
    assert.equal(f.forbidden.length, 0);
    const models = await f.request(null, { path: f.baseURL + "/models" }); assert.equal(models.status, 200); await models.json();
  });

  test(`${protocol}: prefix cache is isolated by credentials, model, tools and Anthropic system`, async (t) => {
    const f = await fixture(t, protocol);
    for (const [change, key] of [[{}, "account-key"], [{ model: "other" }, "account-key"], [{ system: "changed" }, "account-key"], [{ tools: [{ name: "read", input_schema: { type: "object" } }] }, "account-key"], [{}, "another-account"]] as const) {
      const before = f.summaries.length;
      const response = await f.request({ messages: history(), ...change }, { key }); assert.equal(response.status, 200); await response.json();
      assert.equal(f.summaries.length, before + 1);
    }
  });

  test(`${protocol}: rotation alone forwards new messages without rewriting the model summary`, async (t) => {
    const f = await fixture(t, protocol, { compactionMode: "model", sessionRotationFormat: "off", maxRequests: 1 });
    const messages = history();
    for (const count of [7, 9]) {
      const response = await f.request({ messages: messages.slice(0, count) });
      assert.equal(response.status, 200);
      await response.json();
    }
    assert.equal(f.summaries.length, 1);
    assert.notEqual(f.calls[0].headers["session-id"], f.calls[1].headers["session-id"]);
    assert.deepEqual(f.calls[1].body.messages, [...f.calls[0].body.messages, ...messages.slice(7, 9)]);
  });

  for (const compactionMode of ["pack", "off"] as const) {
    for (const sessionRotationFormat of ["dialogue", "newSession"] as const) {
      test(`${protocol}: request limit triggers ${sessionRotationFormat} with message compaction ${compactionMode}`, async (t) => {
        const maxRequests = sessionRotationFormat === "dialogue" ? 1 : 2;
        const f = await fixture(t, protocol, { compactionMode, sessionRotationFormat, maxRequests, maxMessages: 16,
          compactionNotice: true, sessionRotationNotice: true });
        const messages = history();
        const dialogue = { user: "Review changes.", assistant: "Tests passed." };
        f.controls.summaryText = sessionRotationFormat === "dialogue" ? JSON.stringify(dialogue) : "Review changes.\nTests passed.";
        for (let i = maxRequests; i > 0; i--) {
          const prior = messages.slice(0, -2 * i);
          const response = await f.request({ messages: prior });
          assert.equal(response.status, 200);
          assert.doesNotMatch(await response.text(), /会话 ID 已轮换。|上下文已摘要到/);
          assert.equal(f.calls.at(-1).headers["session-id"], "client-session");
          assert.deepEqual(f.calls.at(-1).body.messages, prior);
        }
        assert.equal(f.summaries.length, 0);

        const response = await f.request({ messages });
        assert.equal(response.status, 200);
        const reply = await response.json();
        assert.equal(f.summaries.length, 1);
        const summary = f.summaries[0], call = f.calls.at(-1);
        const prompt = protocol === "chat" ? summary.body.messages[0].content : summary.body.system;
        assert.match(prompt, sessionRotationFormat === "dialogue" ? /dialogue.*JSON/i : /new session/i);
        assert.ok(call.headers["session-id"]);
        assert.notEqual(call.headers["session-id"], "client-session");
        assert.match(JSON.stringify(summary.body.messages), /question 0/);
        assert.doesNotMatch(JSON.stringify(summary.body.messages), /question 5/);
        if (sessionRotationFormat === "dialogue") {
          assert.deepEqual(call.body.messages, [
            { role: "user", content: dialogue.user }, { role: "assistant", content: dialogue.assistant }, ...messages.slice(-3),
          ]);
        } else {
          assert.notEqual(call.headers["session-id"], summary.headers["session-id"]);
          assert.doesNotMatch(JSON.stringify(summary.body.messages), /answer 4/);
          assert.deepEqual(call.body.messages, [{ role: "user", content: f.controls.summaryText }, ...messages.slice(-3)]);
        }

        const content = protocol === "chat" ? reply.choices[0].message.content : reply.content;
        const text = protocol === "chat" ? content : content.map((part) => part.text).join("");
        assert.equal(text, `会话 ID 已轮换。\n\n上下文已摘要到 ${call.body.messages.length} 条消息。\n\nACK`);
        const replay = await f.request({ messages: [...messages, { role: "assistant", content }, { role: "user", content: "Continue" }] });
        assert.equal(replay.status, 200); await replay.json();
        const upstream = JSON.stringify([f.summaries, f.calls]);
        assert.match(upstream, /ACK/);
        assert.doesNotMatch(upstream, /会话 ID 已轮换。|上下文已摘要到/);
      });
    }
  }

  test(`${protocol}: a model summary exhausting the session budget shows both notices only to the client`, async (t) => {
    const f = await fixture(t, protocol, { compactionMode: "model", maxRequests: 1, compactionNotice: true, sessionRotationNotice: true });
    f.controls.summaryText = "Keep the task goal\nand pending changes.";
    const response = await f.request({ messages: history() });
    assert.equal(response.status, 200);
    const reply = await response.json();
    const content = protocol === "chat" ? reply.choices[0].message.content : reply.content;
    const text = protocol === "chat" ? content : content.map((part) => part.text).join("");
    assert.equal(f.summaries.length, 1);
    const summary = f.summaries[0].body;
    assert.match(protocol === "chat" ? summary.messages[0].content : summary.system, /one line/);
    assert.deepEqual(f.calls[0].body.messages[0], { role: "user", content: "Keep the task goal and pending changes." });
    assert.notEqual(f.summaries[0].headers["session-id"], f.calls[0].headers["session-id"]);
    const lines = text.split(/\n+/);
    assert.equal(lines.pop(), "ACK");
    assert.deepEqual(lines.sort(), [`上下文已摘要到 ${f.calls[0].body.messages.length} 条消息。`, "会话 ID 已轮换。"]);
    const replay = await f.request({ messages: [{ role: "user", content: "Start" }, { role: "assistant", content }, ...history()] });
    assert.equal(replay.status, 200); await replay.json();
    assert.equal(f.summaries.length, 2);
    assert.match(JSON.stringify(f.summaries[1].body.messages), /ACK/);
    assert.doesNotMatch(JSON.stringify([f.summaries, f.calls]), /会话 ID 已轮换。|上下文已摘要到/);
  });

  test(`${protocol}: summary and simultaneous rotation prioritize the instruction, including replay`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: 6, maxRequests: 1,
      postCompactionInput: "继续核对", postCompactionEvents: ["compaction", "sessionRotation"] });
    const messages = history();
    for (let i = 0; i < 2; i++) {
      const response = await f.request({ messages });
      assert.equal(response.status, 200); await response.json();
      assert.ok(f.calls[i].body.messages.at(-1).content.endsWith(messages.at(-1).content));
      assert.doesNotMatch(JSON.stringify(f.calls[i].body.messages), /继续核对/);
    }
    assert.equal(f.summaries.length, 1);
    assert.notEqual(f.summaries[0].headers["session-id"], f.calls[0].headers["session-id"]);
  });

  test(`${protocol}: a summary can rotate the session before the inference carrying the custom input`, async (t) => {
    const content = "继续核对 {n}。";
    const f = await fixture(t, protocol, { maxMessages: 10, maxRequests: 1,
      postCompactionInput: content, postCompactionEvents: ["sessionRotation"] });
    const messages = tools(protocol, 12);
    const response = await f.request({ messages });
    assert.equal(response.status, 200);
    await response.json();
    assert.equal(f.summaries.length, 1);
    assert.notEqual(f.summaries[0].headers["session-id"], f.calls[0].headers["session-id"]);
    assert.ok(!JSON.stringify(f.summaries[0].body).includes(content));
    const sent = f.calls[0].body.messages;
    assert.ok(sent.length <= 10);
    assert.deepEqual(sent.slice(-3), [...messages.slice(-2), { role: "user", content }]);
  });

  test(`${protocol}: stable-session request limits rotate IDs without triggering compression`, async (t) => {
    const f = await fixture(t, protocol, { compactionMode: "model", maxMessages: 100, maxRequests: 2 });
    const messages = history().slice(0, 5);
    for (let i = 0; i < 3; i++) { const response = await f.request({ messages }); assert.equal(response.status, 200); await response.json(); }
    assert.equal(f.summaries.length, 0); assert.equal(f.forbidden.length, 0);
    assert.equal(f.calls[0].headers["session-id"], "client-session");
    assert.notEqual(f.calls[2].headers["session-id"], "client-session");
  });

  test(`${protocol}: absent maxMessages is passthrough; optional rotation persists and failed candidates are not published`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: undefined, maxRequests: 1 });
    const messages = tools(protocol);
    for (let i = 0; i < 3; i++) {
      const response = await f.request({ messages, stream: i === 1 }); assert.equal(response.status, 200); await response.text();
      assert.deepEqual(f.calls.at(-1).body.messages, messages);
      await f.restart();
    }
    assert.equal(f.summaries.length, 0); assert.equal(f.forbidden.length, 0);
    const ids = f.calls.map((c) => c.headers["session-id"]);
    assert.equal(ids[0], "client-session"); assert.equal(new Set(ids).size, 3);
    f.controls.reject = true;
    const failure = await f.request({ messages }); assert.equal(failure.status, 400); await failure.text();
    const candidate = f.calls.at(-1).headers["session-id"];
    f.controls.reject = false;
    await f.restart();
    const retry = await f.request({ messages }); await retry.json();
    assert.notEqual(f.calls.at(-1).headers["session-id"], candidate);
  });

  test(`${protocol}: disabling pack reports summary failure instead of sending inference`, async (t) => {
    const f = await fixture(t, protocol, { enablePack: false }); f.controls.summary = "error";
    const response = await f.request({ messages: history() }); assert.equal(response.status, 422);
    assert.deepEqual((await response.json()).error.attempts.map((a) => a.method), ["summary"]);
    assert.equal(f.calls.length, 0); assert.equal(f.forbidden.length, 0);
  });

  test(`${protocol}: no thresholds preserves full message history and client session across restarts`, async (t) => {
    const f = await fixture(t, protocol, { maxMessages: undefined });
    for (let i = 0; i < 3; i++) {
      const messages = tools(protocol), response = await f.request({ messages, stream: i === 1 });
      assert.equal(response.status, 200); await response.text();
      assert.deepEqual(f.calls.at(-1).body.messages, messages);
      assert.equal(f.calls.at(-1).headers["session-id"], "client-session");
      await f.restart();
    }
    assert.equal(f.summaries.length, 0); assert.equal(f.forbidden.length, 0);
  });


  test(`${protocol}: compression and prefix replay count same-provider summaries without resetting the rotation counter`, async (t) => {
    const f = await fixture(t, protocol, { maxRequests: 2 });
    const messages = history();
    for (let i = 0; i < 4; i++) {
      const response = await f.request({ messages }); assert.equal(response.status, 200); await response.json();
      await f.restart();
    }
    const ids = f.calls.map((row) => row.headers["session-id"]);
    assert.equal(f.summaries[0].headers["session-id"], "client-session");
    assert.equal(ids[0], "client-session");
    assert.notEqual(ids[1], ids[0]);
    assert.equal(ids[2], ids[1]);
    assert.notEqual(ids[3], ids[1]);
    assert.equal(f.summaries.length, 1); assert.equal(f.forbidden.length, 0);
  });

}

test("Anthropic text cache hints remain safe to summarize while the system prompt is preserved", async (t) => {
  const f = await fixture(t, "anthropic");
  const messages = history();
  messages[1].content = [{ type: "text", text: "Keep these prior results", cache_control: { type: "ephemeral" } }];
  const system = [{ type: "text", text: "Keep the task constraints", cache_control: { type: "ephemeral" } }];
  const response = await f.request({ messages, system }); assert.equal(response.status, 200); await response.json();
  assert.equal(f.summaries.length, 1); assert.deepEqual(f.calls[0].body.system, system);
});

for (const protocol of ["chat", "anthropic"] as const) {
  test(`${protocol}: enableImageReadTool 仅改写最终推理，摘要保持原样`, async (t) => {
    const f = await fixture(t, protocol, { enableImageReadTool: true });
    const picture = protocol === "chat"
      ? { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } }
      : { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
    const messages = history();
    messages[0].content = [picture];
    messages.at(-1)!.content = [picture, { type: "text", text: "look" }];
    const response = await f.request({ messages });
    assert.equal(response.status, 200); await response.json();
    const sent = f.calls[0].body.messages;
    const call = protocol === "chat" ? sent.at(-2).tool_calls[0] : sent.at(-2).content[0];
    const result = protocol === "chat" ? sent.at(-1) : sent.at(-1).content[0];
    assert.equal((call.function ?? call).name, "view_image");
    assert.equal(result.tool_call_id ?? result.tool_use_id, call.id);
    assert.deepEqual(result.content, [picture]);
    assert.match(JSON.stringify(f.summaries[0].body), /AAAA/);
    assert.doesNotMatch(JSON.stringify(f.summaries[0].body), /view_image/);
  });

  test(`${protocol}: enableImageReadTool 关闭时保持原始图片`, async (t) => {
    const f = await fixture(t, protocol);
    const picture = protocol === "chat"
      ? { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }
      : { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
    const response = await f.request({ messages: [{ role: "user", content: [picture] }] });
    assert.equal(response.status, 200); await response.json();
    assert.deepEqual(f.calls[0].body.messages, [{ role: "user", content: [picture] }]);
  });
}
