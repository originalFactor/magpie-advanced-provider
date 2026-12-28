import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSessionTransport } from "../lib/session-transport.ts";
import { clientSessionKey, completeCodexRequest, mappedRequest } from "../lib/session-identity.ts";
import { historyPrefixHash } from "../lib/history-cache.ts";
import type { JsonObject, Protocol } from "../lib/types.ts";
import type { Policy } from "../lib/core.ts";
import type { ProviderConfig } from "../lib/provider-config.ts";
import type { TransportFetch } from "../lib/session-request.ts";

type RequestOptions = { key?: string; path?: string; method?: string; signal?: AbortSignal; headers?: Record<string, string> };
type FixturePolicy = Omit<Policy, "stateful"> & { stateful?: Partial<Policy["stateful"]> };
type UpstreamCall = { body: JsonObject; sessionId?: string; headers: IncomingHttpHeaders };
type SummaryCall = { body: JsonObject; authorization?: string; userAgent?: string; sessionId?: string };
type InferenceCall = UpstreamCall & SummaryCall & { history: JsonObject[] };
type Stage = "native" | "compact" | "summary";

const summaryPromptStart = "You are an expert context compression engine.";

function captureDiagnostics(t: test.TestContext) {
  const events: JsonObject[] = [];
  t.mock.method(console, "info", (line: string) => {
    const prefix = "[magpie-advanced-provider] ";
    assert.ok(line.startsWith(prefix));
    events.push(JSON.parse(line.slice(prefix.length)));
  });
  return events;
}

async function fixture(t: test.TestContext, policy: FixturePolicy = {}, fetchImpl?: TransportFetch) {
  const root = await mkdtemp(join(tmpdir(), "magpie-server-session-test-"));
  const responses = new Map<string, { reply: JsonObject; history: JsonObject[] }>();
  const conversations = new Map<string, JsonObject[]>([["conv_client", []]]);
  const calls: InferenceCall[] = [], compactions: JsonObject[] = [], summaries: SummaryCall[] = [];
  const sessionTurns = new Map<string, number>(), managementCalls: { path: string; sessionId?: string }[] = [];
  const compactEndpoints: UpstreamCall[] = [], alphaSearches: (UpstreamCall & { raw: string })[] = [];
  let summaryText = "Historical task summary.";
  let counter = 0, failCompaction = false, failCompactEndpoint = false, failSummary = false, summaryFailure = "summary unavailable", delayCompaction = 0, modelTurnLimit = Infinity, sessionTurnLimit = Infinity;
  const upstream = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://local");
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body: JsonObject = raw ? JSON.parse(raw) : undefined;
      const sessionId = req.headers["session-id"] ?? req.headers.session_id ?? body?.prompt_cache_key;
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && url.pathname === "/v1/alpha/search") {
        alphaSearches.push({ raw, body, sessionId, headers: { ...req.headers } });
        res.setHeader("x-native-search", "retained");
        res.end(JSON.stringify({ encrypted_output: "opaque-search-state", output: "Native search result", results: [
          { type: "text_result", ref_id: "turn0search0", url: "https://example.com/result" },
        ] })); return;
      }
      if (req.url === "/summary-api/v1/chat/completions") {
        summaries.push({ body, authorization: req.headers.authorization });
        if (failSummary) { res.writeHead(503).end(JSON.stringify({ error: { code: "summary_down", message: summaryFailure } })); return; }
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "Historical task summary." } }] })); return;
      }
      if (req.method === "GET" && /^\/v1\/responses\/[^/]+$/.test(url.pathname)) {
        managementCalls.push({ path: url.pathname, sessionId });
        const record = responses.get(decodeURIComponent(url.pathname.split("/").at(-1)));
        if (!record) { res.writeHead(404).end("{}"); return; }
        res.end(JSON.stringify(record.reply)); return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/items")) {
        const items = conversations.get(decodeURIComponent(url.pathname.split("/").at(-2)));
        if (!items) { res.writeHead(404).end("{}"); return; }
        assert.equal(url.searchParams.get("order"), "asc");
        const start = url.searchParams.has("after") ? items.findIndex((x) => x.id === url.searchParams.get("after")) + 1 : 0;
        const data = items.slice(start, start + 2);
        res.end(JSON.stringify({ data, has_more: start + 2 < items.length, last_id: data.at(-1)?.id })); return;
      }
      if (req.method === "DELETE" && url.pathname.includes("/items/")) {
        const parts = url.pathname.split("/");
        const items = conversations.get(decodeURIComponent(parts.at(-3)));
        const index = items?.findIndex((item) => item.id === decodeURIComponent(parts.at(-1)));
        if (index === undefined || index < 0) { res.writeHead(404).end("{}"); return; }
        items.splice(index, 1);
        res.end(JSON.stringify({ deleted: true })); return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/items")) {
        const id = decodeURIComponent(url.pathname.split("/").at(-2));
        const items = conversations.get(id);
        if (!items) { res.writeHead(404).end("{}"); return; }
        items.push(...body.items.map((item) => ({ ...item, id: item.id ?? `item_${++counter}` })));
        res.end(JSON.stringify({ data: body.items, has_more: false })); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/conversations") {
        const id = `conv_shadow_${++counter}`;
        conversations.set(id, (body.items ?? []).map((x) => ({ ...x, id: x.id ?? `item_${++counter}` })));
        res.end(JSON.stringify({ id, object: "conversation" })); return;
      }
      if (req.method === "GET" && /^\/v1\/conversations\/[^/]+$/.test(url.pathname)) {
        res.end(JSON.stringify({ id: url.pathname.split("/").at(-1), object: "conversation" })); return;
      }
      if (req.method === "POST" && url.pathname === "/v1/responses/compact") {
        compactEndpoints.push({ body, sessionId, headers: { ...req.headers } });
        if (failCompactEndpoint) { res.writeHead(429).end(JSON.stringify({ error: { type: "rate_limit_error", message: "compact endpoint unavailable" } })); return; }
        res.end(JSON.stringify({ id: `cmp_window_${++counter}`, object: "response.compaction", output: [
          { role: "user", content: "Preserved by standalone compact endpoint." }, { type: "compaction", encrypted_content: "sealed-endpoint-prefix" },
        ] })); return;
      }
      if (req.method !== "POST" || url.pathname !== "/v1/responses") { res.writeHead(404).end("{}"); return; }
      if (sessionId) {
        const turns = sessionTurns.get(sessionId) ?? 0;
        if (turns >= sessionTurnLimit) {
          res.writeHead(400).end(JSON.stringify({ error: { message: "This conversation has reached 100 model turns" } })); return;
        }
        sessionTurns.set(sessionId, turns + 1);
      }
      if (Array.isArray(body.input) && body.input.filter((i) => i.role === "assistant" || ["function_call", "custom_tool_call"].includes(i.type)).length >= modelTurnLimit) {
        res.writeHead(400).end(JSON.stringify({ error: { message: "This conversation has reached 100 model turns" } })); return;
      }
      if (body.input?.at(-1)?.type === "compaction_trigger") {
        compactions.push({ ...body, userAgent: req.headers["user-agent"], sessionId, headers: { ...req.headers } });
        if (delayCompaction) await new Promise((r) => setTimeout(r, delayCompaction));
        if (failCompaction) { res.writeHead(503).end(JSON.stringify({ error: { code: "trigger_down", message: "trigger unavailable" } })); return; }
        assert.equal(body.stream, true, "native compaction uses the verified streaming protocol");
        const reply = { id: `resp_internal_${++counter}`, status: "completed", output: [{ type: "compaction", id: `cmp_${counter}`, encrypted_content: "sealed-prefix" }] };
        res.setHeader("content-type", "text/event-stream");
        const item = `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: reply.output[0] })}\r\n\r\n`;
        res.write(item.slice(0, 13)); res.write(item.slice(13));
        // Exercise item recovery when the terminal response omits its output.
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { ...reply, output: [] } })}\r\n\r\ndata: [DONE]\r\n\r\n`); return;
      }
      if (body.input?.[0]?.role === "system" && body.input[0].content?.startsWith?.(summaryPromptStart)) {
        summaries.push({ body, sessionId, authorization: req.headers.authorization, userAgent: req.headers["user-agent"] });
        if (failSummary) { res.writeHead(503).end(JSON.stringify({ error: { code: "summary_down", message: summaryFailure } })); return; }
        res.setHeader("content-type", "text/event-stream");
        res.end(`data: ${JSON.stringify({ type: "response.completed", response: { id: `summary_${++counter}`, status: "completed", output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: summaryText }] },
        ] } })}\n\n`); return;
      }
      const incoming = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input ?? [];
      const conversation = typeof body.conversation === "string" ? body.conversation : body.conversation?.id;
      const previous = body.previous_response_id && responses.get(body.previous_response_id);
      if (body.previous_response_id && !previous) { res.writeHead(404).end("{}"); return; }
      const base = conversation ? conversations.get(conversation) : previous?.history ?? [];
      if (!base) { res.writeHead(404).end("{}"); return; }
      calls.push({ body, authorization: req.headers.authorization, userAgent: req.headers["user-agent"], sessionId, headers: { ...req.headers }, history: [...base, ...incoming] });
      if (body.metadata?.reject) { res.writeHead(typeof body.metadata.reject === "number" ? body.metadata.reject : 400).end(JSON.stringify({ error: { message: "deliberate request rejection" } })); return; }
      if (body.metadata?.delay) await new Promise((r) => setTimeout(r, body.metadata.delay));
      const id = `resp_${++counter}`;
      const output = body.metadata?.tool ? [{ type: "function_call", id: `fc_${counter}`, call_id: "active_call", name: "read", arguments: "{}" }]
        : [{ type: "message", role: "assistant", id: `msg_${counter}`, status: "completed", content: [{ type: "output_text", text: body.metadata?.replyText ?? `reply ${id}`, annotations: [] }] }];
      const reply = { id, object: "response", status: "completed", model: body.model, previous_response_id: body.previous_response_id ?? null, conversation: conversation ? { id: conversation } : null, output, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } };
      const history = [...base, ...incoming, ...output];
      responses.set(id, { reply, history });
      if (conversation) conversations.set(conversation, history.map((x) => ({ ...x, id: x.id ?? `item_${++counter}` })));
      if (body.metadata?.breakBeforeID) { res.destroy(); return; }
      if (!body.stream) { res.end(JSON.stringify(reply)); return; }
      res.setHeader("content-type", "text/event-stream");
      const created = { type: "response.created", response: { ...reply, status: "in_progress", output: [] } };
      // Deliberately fragment an SSE frame across network chunks.
      const first = `event: response.created\nid: keep-event-id\ndata: ${JSON.stringify(created)}\n\n`;
      res.write(first.slice(0, 19)); res.write(first.slice(19));
      if (body.metadata?.delayFinal) await new Promise((r) => setTimeout(r, body.metadata.delayFinal));
      if (body.metadata?.truncate) { res.end(); return; }
      if (body.metadata?.deltaOnly) {
        for (const delta of ["working <HAND", "OFF.md>检查已完成", "</HANDOFF.md>"]) {
          res.write(sse({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta }));
        }
        res.end(sse({ type: "response.completed", response: { ...reply, output: [] } }));
        return;
      }
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: output[0] })}\n\n`);
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "streamed text" })}\n\n`);
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: output[0] })}\n\n`);
      res.end(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: reply })}\n\n`);
    } catch (error) { res.writeHead(500).end(JSON.stringify({ error: String(error) })); }
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const upstreamURL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/responses`;
  const options = { providers: { limited: {
    maxMessages: 4, ...policy,
    stateful: { enabled: true, url: upstreamURL, ...policy.stateful },
  } } };
  const summaryProviders = { "summary-fixture": { protocol: "chat", baseURL: upstreamURL.replace("/v1/responses", "/summary-api/v1"), key: "separate-summary-key", models: ["small"] } };
  let proxy = await createSessionTransport(options, { stateDir: root, fetchImpl, summaryProviders });
  async function request(body: JsonObject, { key = "tenant-a", path = "/responses", method = "POST", signal, headers = {} }: RequestOptions = {}) {
    return proxy.fetch("limited", `${upstreamURL.replace(/\/responses$/, "")}${path}`, {
      method, signal, headers: { ...headers, authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: method === "GET" ? undefined : JSON.stringify({ model: "test", ...body }),
    });
  }
  async function turn(body: JsonObject, opts?: RequestOptions): Promise<JsonObject> {
    const response = await request(body, opts), text = await response.text();
    assert.equal(response.status, 200, text); return JSON.parse(text);
  }
  t.after(async () => {
    await proxy.close(); await new Promise((r) => upstream.close(r)); await rm(root, { recursive: true, force: true });
  });
  return {
    root, upstreamURL, calls, compactions, compactEndpoints, alphaSearches, summaries, conversations, responses, request, turn, sessionTurns, managementCalls,
    failCompaction() { failCompaction = true; },
    failCompactEndpoint() { failCompactEndpoint = true; },
    failSummary(message?: string) { failSummary = true; if (message) summaryFailure = message; },
    setSummaryText(text: string) { summaryText = text; },
    setModelTurnLimit(n: number) { modelTurnLimit = n; },
    setSessionTurnLimit(n: number) { sessionTurnLimit = n; },
    delayCompaction(ms: number) { delayCompaction = ms; },
    async restart() { await proxy.close(); proxy = await createSessionTransport(options, { stateDir: root, fetchImpl, summaryProviders }); },
    async secondOwner(overrides: Policy = {}) {
      return createSessionTransport({ providers: { limited: { ...options.providers.limited, ...overrides } } }, { stateDir: root, summaryProviders });
    },
  };
}

test("notice cleanup preserves ordinary assistant text and later blocks", async (t) => {
  const f = await fixture(t);
  const notice = "上下文已强制压缩到 2 条消息。\n\n";
  const plain = { role: "assistant", content: "上下文已摘要。" };
  const space = { type: "output_text", text: "  " };
  const blocks = [space, { type: "output_text", text: "正文" }, { type: "output_text", text: notice + "引用" }];
  await f.turn({ input: [plain, { role: "assistant", content: [
    { type: "output_text", text: "会话 ID 已轮换。" }, space, { type: "output_text", text: notice }, ...blocks,
  ] }] });
  assert.deepEqual(f.calls[0].body.input, [plain, { role: "assistant", content: blocks }]);
});

test("native replay follows the actual cut across tail edits, rollback, replacement and expiry", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  const options = { headers: { "session-id": "edit-history" } };
  const send = (input: JsonObject[]) => f.turn({ input, store: false }, options);
  const input = Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "turn " + i }));
  await send(input);
  const count = f.compactions[0].input.length - 1;
  const edited = [...input.slice(0, count), { role: "user", content: "edited" }];
  await f.restart();
  await send(edited);
  assert.equal(f.compactions.length, 1);
  assert.deepEqual(f.calls.at(-1).body.input, [f.calls[0].body.input[0], edited.at(-1)]);
  const branch = [{ role: "user", content: "branch" }, ...input.slice(1)];
  await send(branch);
  await send(input);
  assert.equal(f.compactions.length, 3, "the new branch evicted the old prefix");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(23 * 60 * 60 * 1000);
  await send(input);
  assert.equal(f.compactions.length, 3);
  t.mock.timers.tick(60 * 60 * 1000 + 1);
  await send(input);
  assert.equal(f.compactions.length, 4, "reads do not extend the deadline");
});

test("a cold oversized tool loop rebuilds one reusable native prefix in bounded passes", async (t) => {
  const input = loopHistory(14);
  const maxInputChars = 510;
  const f = await fixture(t, { maxMessages: 6, compactionMode: "responses", responses: { maxInputChars } });
  const send = () => f.turn({ input, store: false }, { headers: { "session-id": "cold" } });
  await send();
  const calls = f.compactions.length;
  assert.ok(calls > 1);
  const seen: JsonObject[] = [];
  for (const [index, call] of f.compactions.entries()) {
    const part = call.input.slice(0, -1);
    assert.ok(JSON.stringify(part).length <= maxInputChars);
    if (index) assert.equal(part.shift().type, "compaction");
    assert.equal(part.at(-1).type, "function_call_output");
    seen.push(...part);
  }
  assert.deepEqual([...seen, ...f.calls[0].body.input.slice(1)], input);
  await f.restart();
  await send();
  assert.equal(f.compactions.length, calls);
  assert.deepEqual(f.calls[1].body.input, f.calls[0].body.input);
});

test("Responses history endpoints remove local notices before forwarding even with both limits disabled", async (t) => {
  const sent: JsonObject[] = [];
  const f = await fixture(t, { enableAlphaSearch: true, maxMessages: 0 }, async (_, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({});
  });
  const input = [
    { role: "user", content: "Start" },
    { role: "assistant", content: " \n会话 ID 已轮换。\r\n\r\n上下文已摘要到 2 条消息。\n\nResult" },
    { role: "assistant", content: [{ type: "output_text", text: "上下文已打包到 1 条消息。" }] },
  ];
  for (const path of ["/responses/input_tokens", "/responses/compact/", "/alpha/search"]) {
    await f.turn({ input }, { path });
    assert.deepEqual(sent.at(-1).input, [input[0], { role: "assistant", content: "Result" }]);
  }
});

test("empty consecutive messages are removed before message counting and forwarding", async (t) => {
  const f = await fixture(t, { maxMessages: 3 });
  const response = await f.request({ input: [
    { role: "user", content: "first" },
    { role: "assistant", content: "" },
    { role: "user", content: [] },
    { role: "assistant", content: [{ type: "output_text", text: "  " }] },
    { role: "user", content: "last" },
  ] });
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls[0].body.input, [
    { role: "user", content: "first" },
    { role: "user", content: "last" },
  ]);
  assert.equal(f.compactions.length, 0);
});

for (const stream of [false, true]) test(`Responses window prompts preserve instructions and input counts (stream=${stream})`, async (t) => {
  const f = await fixture(t, { maxMessages: 1, contextWindowPrompt: true });
  const response = await f.request({ input: "Continue", instructions: "Keep constraints", stream });
  assert.equal(response.status, 200); await response.text();
  assert.match(f.calls[0].body.instructions, /^Keep constraints\n\n.*1 条消息/);
  assert.deepEqual(f.calls[0].body.input, [{ role: "user", content: "Continue" }]);
  assert.equal(f.compactions.length, 0);
});

test("Responses window prompts survive chain compaction without entering internal requests or history", async (t) => {
  const f = await fixture(t, { contextWindowPrompt: "Window {n}; batch tools ({n})." });
  const a = await f.turn({ input: "first", instructions: "Keep constraints" });
  const b = await f.turn({ input: "second", previous_response_id: a.id, instructions: "Keep constraints" });
  const c = await f.turn({ input: "third", previous_response_id: b.id, instructions: "Keep constraints" });
  assert.equal(f.compactions.length, 1);
  assert.equal(f.compactions[0].instructions, "Keep constraints");
  for (const call of f.calls) {
    assert.equal(call.body.instructions, "Keep constraints\n\nWindow 4; batch tools (4).");
    assert.doesNotMatch(JSON.stringify(call.history), /Window 4; batch tools/);
  }
  await f.restart();
  await f.turn({ input: "fourth", previous_response_id: c.id });
  assert.equal(f.calls.at(-1).body.instructions, "Window 4; batch tools (4).");
  assert.equal(f.calls.at(-1).body.previous_response_id, c.id);
});

test("Responses window prompts leave summary and prefix replay unchanged", async (t) => {
  const f = await fixture(t, { maxMessages: 8, contextWindowPrompt: "Window {n}; batch tools." });
  f.failCompaction(); f.failCompactEndpoint();
  const input = loopHistory();
  const body = { input, instructions: "Keep constraints", store: false };
  await f.turn(body);
  assert.equal(f.summaries.length, 1);
  for (const internal of [f.compactions[0], f.compactEndpoints[0].body, f.summaries[0].body])
    assert.doesNotMatch(JSON.stringify(internal), /Window 8; batch tools\./);
  await f.restart();
  await f.turn({ ...body, input: [...input, { role: "assistant", content: "ACK" }, { role: "user", content: "Continue" }] });
  assert.equal(f.compactions.length, 1); assert.equal(f.summaries.length, 1);
  for (const call of f.calls) assert.equal(call.body.instructions, "Keep constraints\n\nWindow 8; batch tools.");
});

test("Responses window prompt is disabled by default and without a message limit", async (t) => {
  for (const policy of [{}, { contextWindowPrompt: false }, { maxMessages: 0, contextWindowPrompt: true }, { maxMessages: undefined, contextWindowPrompt: "Window {n}" }]) {
    const f = await fixture(t, policy);
    await f.turn({ input: "Continue", instructions: "Keep constraints" });
    assert.equal(f.calls[0].body.instructions, "Keep constraints");
    await f.turn({ input: "New request" });
    assert.equal(f.calls[1].body.instructions, undefined);
  }
});

for (const stream of [false, true]) {
  test(`Responses rotation notice stays out of replayed inference and compaction (stream=${stream})`, async (t) => {
    const f = await fixture(t, { sessionRotationNotice: true, stateful: { maxRequests: 1 } });
    const opts = { headers: { "session-id": "rotation-notice" } };
    const user = { role: "user", content: "Continue" };
    const first = await f.turn({ input: "Start", store: false }, opts);
    assert.doesNotMatch(JSON.stringify(first.output), /会话 ID 已轮换。/);
    const response = await f.request({ input: [user], store: false, stream }, opts);
    assert.equal(response.status, 200);
    const events = stream ? streamEvents(await response.text()) : undefined;
    const reply = events ? events.at(-1).response : await response.json();
    const notice = "会话 ID 已轮换。\n\n";
    if (events) {
      assert.equal(events.at(-1).type, "response.completed");
      assert.equal(events.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join(""), notice + "streamed text");
    }
    assert.notEqual(f.calls[1].sessionId, f.calls[0].sessionId);
    assert.equal(reply.output.length, 2);
    assert.equal(reply.output[0].content[0].text, notice);
    const answer = reply.output[1];
    assert.match(answer.content[0].text, /^reply resp_/);
    const replay = [user, ...reply.output];
    const next = { role: "user", content: "Next" };
    await f.turn({ input: [...replay, next], store: false }, opts);
    assert.deepEqual(f.calls[2].body.input, [user, answer, next]);
    await f.turn({ input: [...replay, ...loopHistory()], store: false }, opts);
    assert.equal(f.compactions.length, 1);
    assert.ok(JSON.stringify(f.compactions[0].input).includes(answer.content[0].text));
    assert.doesNotMatch(JSON.stringify([f.calls, f.compactions]), /会话 ID 已轮换。/);
  });

  test(`compaction notice continues inference and resumes after restart (stream=${stream})`, async (t) => {
    const f = await fixture(t, { maxMessages: 8, compactionNotice: true, stateful: { maxRequests: 1 } });
    const input = Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` }));
    const response = await f.request({ input, stream });
    assert.equal(response.status, 200);
    let reply: JsonObject;
    if (stream) {
      const events = (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
      assert.equal(events[0].type, "response.created");
      assert.equal(events.at(-1).type, "response.completed");
      assert.equal(events.find((event) => event.type === "response.output_text.delta" && event.delta).delta, `上下文已压缩到 ${f.calls[0].body.input.length} 条消息。\n\n`);
      reply = events.at(-1).response;
    } else reply = await response.json();
    const visible = reply.output.filter((item) => item.content?.some((part) => part.text));
    assert.equal(visible[0].content[0].text, `上下文已压缩到 ${f.calls[0].body.input.length} 条消息。\n\n`);
    assert.equal(f.calls.length, 1);
    assert.equal(visible.length, 2);
    assert.match(visible[1].content[0].text, /reply resp_/);
    assert.equal(f.compactions.length, 1);
    await f.restart();
    const retrieved = await f.request(undefined, { path: `/responses/${reply.id}`, method: "GET" });
    assert.deepEqual(await retrieved.json(), reply);
    const next = await f.turn({ previous_response_id: reply.id, input: "continue" });
    assert.equal(next.previous_response_id, reply.id);
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].body.previous_response_id, undefined);
    assert.ok(f.calls[1].sessionId);
    assert.equal(f.calls[1].body.input[0].type, "compaction");
    assert.doesNotMatch(JSON.stringify(f.calls[1].body.input), /上下文已压缩/);
    assert.deepEqual(f.calls[1].body.input.at(-2), visible[1]);
  });
}

test("Responses notice is readable before upstream headers and shares one response lifecycle", async (t) => {
  const { promise: waiting, resolve: release } = Promise.withResolvers<void>();
  t.after(() => release());
  const f = await fixture(t, { maxMessages: 8, compactionNotice: true }, async (url, init) => {
    const body = init.body && JSON.parse(init.body as string);
    if (body?.input?.at(-1)?.type !== "compaction_trigger") await waiting;
    return fetch(url, init);
  });
  const input = Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` }));
  const response = await f.request({ input, stream: true, metadata: { tool: true } });
  const reader = response.body.getReader();
  let text = new TextDecoder().decode((await reader.read()).value);
  while (!text.includes("上下文已压缩")) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /上下文已压缩/);
  assert.doesNotMatch(text, /response.completed/);
  assert.equal(f.calls.length, 0);
  release();
  for (;;) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); }
  const events = text.split(/\r?\n/).filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  assert.equal(events.filter((event) => event.type === "response.created").length, 1);
  assert.equal(events.filter((event) => event.type === "response.completed").length, 1);
  assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, index) => index));
  const reply = events.at(-1).response;
  assert.equal(reply.id, events[0].response.id);
  assert.equal(reply.output.at(-1).type, "function_call");
  assert.equal(events.find((event) => event.type === "response.output_item.done" && event.item.type === "function_call").output_index, reply.output.length - 1);
  await f.restart();
  await f.turn({ previous_response_id: reply.id, input: [{ type: "function_call_output", call_id: "active_call", output: "tool result" }] });
  assert.equal(f.calls.at(-1).body.input.at(-2).type, "function_call");
});

test("truncated Responses notice streams recover the upstream reply after restart", async (t) => {
  const f = await fixture(t, { maxMessages: 8, compactionNotice: true });
  const input = Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` }));
  const response = await f.request({ input, stream: true, metadata: { truncate: true } });
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  const id = JSON.parse(first.split("\n").find((line) => line.startsWith("data: ")).slice(6)).response.id;
  while (!(await reader.read()).done) {}
  await f.restart();
  await f.turn({ previous_response_id: id, input: "continue" });
  assert.equal(f.calls.length, 2);
  assert.match(JSON.stringify(f.calls[1].body.input), /reply resp_/);
  const retrieved = await f.request(undefined, { path: `/responses/${id}`, method: "GET" });
  assert.equal((await retrieved.json()).output.find((item) => item.content?.[0]?.text).content[0].text, `上下文已压缩到 ${f.calls[0].body.input.length} 条消息。\n\n`);
});

test("truncated stateless inference reuses the completed compaction on retry", async (t) => {
  const events = captureDiagnostics(t);
  const f = await fixture(t, { maxMessages: 8, compactionNotice: true, diagnostics: true });
  const input = loopHistory();
  const response = await f.request({ input, store: false, stream: true, metadata: { truncate: true } });
  const reader = response.body.getReader();
  let first = "", notice: JsonObject | undefined;
  while (!notice) {
    first += new TextDecoder().decode((await reader.read()).value);
    notice = first.split("\n").filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6))).find((event) => event.type === "response.output_item.done" && event.item.content?.[0]?.text)?.item;
  }
  while (!(await reader.read()).done) {}
  assert.equal(f.compactions.length, 1);
  await f.restart();
  await f.turn({ input: [...input, notice, { role: "assistant", content: " " }], store: false });
  assert.equal(f.compactions.length, 1, "retry should reuse the successful compaction");
  assert.equal(f.calls.at(-1).body.input[0].type, "compaction");
  assert.ok(!events.some((event) => event.event === "inference_stream_failed"));
  assert.equal(events.filter((event) => event.event === "planning").at(-1).cache.matchedPrefix, f.compactions[0].input.length - 1);
});

test("an upstream turn limit reduces cold rebuild batches without splitting tools", async (t) => {
  const f = await fixture(t, { maxMessages: 8, compactionMode: "responses" });
  f.setModelTurnLimit(5);
  const input = loopHistory(16);
  await f.turn({ input, store: false });
  const passes = f.compactions.length;
  assert.ok(passes > 1);
  assert.equal(f.compactEndpoints.length, 0);
  assert.ok(f.compactions.slice(1).every(call => call.input[0].type === "compaction"));
  await f.turn({ input, store: false });
  assert.equal(f.compactions.length, passes);
});

test("Responses compaction notice continues inference after pack fallback", async (t) => {
  const f = await fixture(t, { maxMessages: 8, compactionNotice: true });
  f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
  const input = Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` }));
  const reply = await f.turn({ input, store: false });
  assert.equal(reply.output[0].content[0].text, `上下文已打包到 ${f.calls[0].body.input.length} 条消息。\n\n`);
  assert.equal(f.calls.length, 1);
  await f.restart();
  await f.turn({ input: [...input, { role: "assistant", content: reply.output[0].content[0].text }, { role: "user", content: "continue" }], store: false });
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].body.input[0].content, /original_messages_json/);
});

test("Responses 续接时图片调用 ID 各自独立，重建历史时使用原始用户图片", async (t) => {
  const f = await fixture(t, { maxMessages: 8, enableImageReadTool: true });
  const picture = { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" };
  const input = [{ role: "user", content: [{ type: "input_text", text: "describe" }, picture] }];
  const first = await f.turn({ input });
  const second = await f.turn({ input, previous_response_id: first.id });
  const calls = f.calls[1].history.filter((item) => item.name === "view_image");
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].call_id, calls[1].call_id);
  assert.equal(f.calls[1].body.previous_response_id, first.id);

  // The two stored turns occupy eight upstream items. The next turn must replay local history.
  const plain = await f.secondOwner({ enableImageReadTool: false });
  t.after(() => plain.close());
  const response = await plain.fetch("limited", f.upstreamURL, {
    method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" },
    body: JSON.stringify({ model: "test", previous_response_id: second.id, input: "continue" }),
  });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(f.calls[2].body.previous_response_id, undefined);
  assert.deepEqual(f.calls[2].body.input, [...input, ...first.output, ...input, ...second.output, { role: "user", content: "continue" }]);
});

test("Responses 会话轮换后压缩保留用户文字和单份工具图片，移除自动追加文字", async (t) => {
  const f = await fixture(t, { maxMessages: 3, enableImageReadTool: true, stateful: { maxRequests: 1 },
    postCompactionInput: "auto-rotate", postCompactionEvents: ["sessionRotation"] });
  const conversation = "conv_client";
  const picture = { type: "input_image", image_url: "data:image/png;base64,AAAA" };
  const text = { type: "input_text", text: "describe" };
  await f.turn({ conversation, input: "first" });
  await f.turn({ conversation, input: [{ role: "user", content: [text, picture] }] });
  assert.equal(f.calls[1].body.input[0].content.at(-1).text, "auto-rotate");
  await f.restart();
  await f.turn({ conversation, input: "next" });
  const input = f.compactions[0].input;
  assert.deepEqual(input.find((item: JsonObject) => item.content?.[0]?.text === "describe").content, [text]);
  assert.deepEqual(input.find((item: JsonObject) => item.type === "function_call_output").output, [picture]);
});

test("Responses media survives pack fallback, replay, and provider restart", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
  const media = { type: "input_image", image_url: "https://example.test/screenshot.png" };
  const input = loopHistory();
  input[0].content = [{ type: "input_text", text: "Inspect the image" }, media];
  const reply = await f.turn({ input, store: false });
  const packed = f.calls.at(-1).body.input;
  assert.deepEqual(packed[0].content[1], media);
  assert.match(packed[0].content[0].text, /historical_media/);
  await f.restart();
  await f.turn({ input: [...input, ...reply.output, { role: "user", content: "Continue" }], store: false });
  assert.deepEqual(f.calls.at(-1).body.input[0].content[1], media);
});

for (const stream of [false, true]) {
  test(`forced pack notice reports the retained item count (stream=${stream})`, async (t) => {
    const f = await fixture(t, { maxMessages: 8, maxRetainedRatio: 0.125, compactionNotice: true });
    f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
    const response = await f.request({ input: loopHistory(), store: false, stream });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, new RegExp(`上下文已强制打包到 ${f.calls[0].body.input.length} 条消息。`));
    assert.match(JSON.stringify(f.calls[0].body.input), /result 7/);
  });
}

test("conversation compaction notice updates the shadow before returning", async (t) => {
  const f = await fixture(t, { maxMessages: 8, compactionNotice: true });
  f.conversations.set("conv_notice", Array.from({ length: 8 }, (_, index) => ({ id: `item_notice_${index}`, role: index % 2 ? "assistant" : "user", content: `turn ${index}` })));
  const reply = await f.turn({ conversation: "conv_notice", input: "new task" });
  assert.equal(reply.output[0].content[0].text, `上下文已压缩到 ${f.calls[0].history.length} 条消息。\n\n`);
  assert.equal(f.calls.length, 1);
  await f.restart();
  await f.turn({ conversation: "conv_notice", input: "continue" });
  assert.equal(f.calls.length, 2);
  const history = f.conversations.get(f.calls[1].body.conversation);
  assert.equal(history[0].type, "compaction");
  assert.match(JSON.stringify(history), /new task/);
  assert.match(JSON.stringify(history), /reply resp_/);
});

test("previous_response_id creates a fresh compacted chain and echoes the client's parent", async (t) => {
  const f = await fixture(t);
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  const c = await f.turn({ input: "third", previous_response_id: b.id, instructions: "preserve", tools: [{ type: "function", name: "read", parameters: {} }] });
  assert.equal(c.previous_response_id, b.id);
  assert.equal(f.compactions.length, 1);
  assert.equal(f.compactEndpoints.length, 0);
  assert.equal(f.summaries.length, 0);
  assert.equal(f.calls.at(-1).body.previous_response_id, undefined);
  assert.equal(f.calls.at(-1).body.input[0].type, "compaction");
  assert.equal(f.calls.at(-1).body.instructions, "preserve");
  assert.equal(f.calls.at(-1).body.tools[0].name, "read");
  const d = await f.turn({ input: "fourth", previous_response_id: c.id });
  assert.equal(f.calls.at(-1).body.previous_response_id, c.id);
  assert.equal(d.previous_response_id, c.id);
  const retrieved = await f.request(undefined, { path: `/responses/${c.id}`, method: "GET" });
  assert.equal((await retrieved.json()).previous_response_id, b.id);
});

test("server chain request counts rotate IDs without compaction", async (t) => {
  const f = await fixture(t, { maxMessages: 100, stateful: { maxRequests: 2 } });
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  await f.turn({ input: "third", previous_response_id: b.id });
  assert.equal(f.compactions.length, 0);
  assert.equal(f.calls.at(-1).body.previous_response_id, b.id);
  assert.match(f.calls.at(-1).sessionId, /^[0-9a-f-]{36}$/);
});

test("response snapshots survive a provider restart and isolate credentials", async (t) => {
  const f = await fixture(t);
  const a = await f.turn({ input: "private first" });
  await f.restart();
  const denied = await f.request({ input: "steal context", previous_response_id: a.id }, { key: "tenant-b" });
  assert.equal(denied.status, 409);
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  await f.restart();
  const c = await f.turn({ input: "third", previous_response_id: b.id });
  assert.equal(c.previous_response_id, b.id);
  const files = (await readdir(f.root)).filter((x) => x.endsWith(".json"));
  assert.ok(files.length >= 3);
  for (const file of files) {
    if (process.platform !== "win32") assert.equal((await stat(join(f.root, file))).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(join(f.root, file), "utf8"), /Bearer tenant-a/);
  }
});

test("immutable response snapshots preserve branches from the same parent", async (t) => {
  const f = await fixture(t, { maxMessages: 100 });
  const parent = await f.turn({ input: "root" });
  const [left, right] = await Promise.all([
    f.turn({ previous_response_id: parent.id, input: "left branch" }),
    f.turn({ previous_response_id: parent.id, input: "right branch" }),
  ]);
  await f.turn({ previous_response_id: left.id, input: "left continuation" });
  assert.match(JSON.stringify(f.calls.at(-1).history), /left branch/);
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).history), /right branch/);
  await f.turn({ previous_response_id: right.id, input: "right continuation" });
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).history), /left branch/);
});

test("conversation keeps the client ID while rotating and durably mapping the upstream ID", async (t) => {
  const f = await fixture(t);
  await f.turn({ conversation: "conv_client", input: "first" });
  await f.turn({ conversation: { id: "conv_client" }, input: "second" });
  const c = await f.turn({ conversation: "conv_client", input: "third" });
  assert.equal(c.conversation.id, "conv_client");
  assert.notEqual(f.calls.at(-1).body.conversation, "conv_client");
  const shadow = f.calls.at(-1).body.conversation;
  assert.equal(f.conversations.get(shadow)[0].type, "compaction");
  assert.equal(f.conversations.get("conv_client").filter((x) => x.role === "user").length, 2);
  await f.restart();
  const d = await f.turn({ conversation: "conv_client", input: "fourth" });
  assert.equal(d.conversation.id, "conv_client");
  assert.equal(f.calls.at(-1).body.conversation, shadow);
  const retrieved = await f.request(undefined, { path: "/conversations/conv_client", method: "GET" });
  assert.equal((await retrieved.json()).id, "conv_client");
});

test("concurrent conversation requests serialize across compaction", async (t) => {
  const f = await fixture(t);
  await f.turn({ conversation: "conv_client", input: "first" });
  await f.turn({ conversation: "conv_client", input: "second" });
  const a = f.turn({ conversation: "conv_client", input: "third", metadata: { delay: 40 } });
  await new Promise((r) => setTimeout(r, 10));
  const b = f.turn({ conversation: "conv_client", input: "fourth" });
  await Promise.all([a, b]);
  assert.equal(f.compactions.length, 1);
  assert.equal(f.calls.at(-1).body.input.at(-1).content, "fourth");
  assert.match(JSON.stringify(f.calls.at(-1).history), /third/);
});

test("streamed response IDs are preserved, parent/conversation IDs are rewritten, and terminal state is committed", async (t) => {
  const f = await fixture(t);
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  const streamed = await f.request({ input: "third", previous_response_id: b.id, stream: true });
  const text = await streamed.text();
  assert.match(text, /streamed text/);
  assert.doesNotMatch(text, /resp_internal|sealed-prefix/);
  const events = text.split("\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
  for (const event of events.filter((x) => x.response)) assert.equal(event.response.previous_response_id, b.id);
  const final = events.at(-1).response;
  await f.restart();
  await f.turn({ input: "fourth", previous_response_id: final.id });
  assert.equal(f.calls.at(-1).body.previous_response_id, undefined);
  assert.match(JSON.stringify(f.calls.at(-1).body.input), /third/);
  await f.turn({ conversation: "conv_client", input: "one" });
  await f.turn({ conversation: "conv_client", input: "two" });
  const cs = await f.request({ conversation: "conv_client", input: "three", stream: true });
  const ct = await cs.text();
  for (const event of ct.split("\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6))).filter((x) => x.response)) assert.equal(event.response.conversation.id, "conv_client");
});

test("truncated streams recover by retrieving the actual upstream response, without relying on notifications", async (t) => {
  const f = await fixture(t);
  const broken = await f.request({ input: "first", stream: true, metadata: { truncate: true } });
  assert.doesNotMatch(await broken.text(), /response.completed/);
  const id = [...f.responses.keys()].at(-1);
  await f.restart();
  await f.turn({ input: "second", previous_response_id: id });
  assert.match(JSON.stringify(f.calls.at(-1).history), /reply resp_/);
  const cb = await f.request({ input: "first", conversation: "conv_client", stream: true, metadata: { truncate: true } });
  assert.doesNotMatch(await cb.text(), /response.completed/);
  await f.restart();
  const next = await f.turn({ input: "second", conversation: "conv_client" });
  assert.equal(next.conversation.id, "conv_client");
});

test("pack is last fallback; a failed trigger uses the standalone compact endpoint", async (t) => {
  const f = await fixture(t); f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  await f.turn({ input: "third", previous_response_id: b.id });
  assert.equal(f.compactions.length, 1);
  assert.equal(f.summaries.length, 1);
  assert.match(JSON.stringify(f.calls.at(-1).body.input), /original_messages_json/);
  const native = await fixture(t);
  native.failCompaction();
  const n1 = await native.turn({ input: "first" });
  const n2 = await native.turn({ input: "second", previous_response_id: n1.id });
  await native.turn({ input: "third", previous_response_id: n2.id });
  assert.equal(native.compactions.length, 1);
  assert.equal(native.compactEndpoints.length, 1);
  assert.equal(native.summaries.length, 0);
  assert.ok(native.calls.at(-1).body.input.some((x) => x.encrypted_content === "sealed-endpoint-prefix"));
  assert.ok(native.calls.at(-1).body.input.some((x) => x.content === "Preserved by standalone compact endpoint."));
});

test("both native failures use a same-provider summary without changing session identity", async (t) => {
  const f = await fixture(t);
  f.failCompaction(); f.failCompactEndpoint();
  const opts = { headers: { "session-id": "old-summary-session", "user-agent": "Codex test UA" } };
  await f.turn({ input: loopHistory(), prompt_cache_key: "old-summary-session", store: false }, opts);
  assert.equal(f.compactions.length, 1); assert.equal(f.compactEndpoints.length, 1); assert.equal(f.summaries.length, 1);
  const summary = f.summaries[0], generation = f.compactions[0].sessionId;
  assert.equal(generation, "old-summary-session");
  assert.equal(f.compactEndpoints[0].sessionId, generation);
  assert.equal(summary.sessionId, generation); assert.equal(summary.body.prompt_cache_key, generation);
  assert.equal(summary.authorization, "Bearer tenant-a"); assert.equal(summary.userAgent, "Codex test UA");
  assert.equal(summary.body.model, "test");
  assert.match(JSON.stringify(f.calls.at(-1).body.input), /Historical task summary/);
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).body.input), /original_messages_json/);
  await f.restart();
  await f.turn({ input: "continue", prompt_cache_key: "old-summary-session", store: false }, opts);
  assert.equal(f.calls.at(-1).sessionId, generation);
});

test("summary and pack reuse encrypted cached history after native compaction fails", async (t) => {
  for (const fallback of ["summary", "pack"]) {
    const f = await fixture(t, { maxMessages: 8 });
    const history = (length: number) => Array.from({ length }, (_, index) => ({
      role: index % 2 ? "assistant" : "user", content: `original turn ${index}: ${"keep this context ".repeat(8)}`,
    }));
    const options = { headers: { "session-id": `raw-history-${fallback}` } };
    const request = (input: JsonObject[]) => f.turn({ input, prompt_cache_key: `raw-history-${fallback}`, store: false }, options);

    await request(history(9));
    assert.equal(f.compactions.length, 1, "the initial history is compacted successfully");
    f.failCompaction(); f.failCompactEndpoint();
    if (fallback === "pack") f.failSummary();
    await request(history(17));

    assert.equal(f.compactions.length, 2);
    assert.match(JSON.stringify(f.compactions.at(-1).input), /sealed-prefix/, "native compaction still receives the cached prefix");
    assert.equal(f.summaries.length, 1);
    const summaryInput = JSON.stringify(f.summaries[0].body.input);
    assert.doesNotMatch(summaryInput, /original turn 0/);
    assert.deepEqual(f.summaries[0].body.input.find((item) => item.type === "compaction"),
      f.compactions.at(-1).input.find((item) => item.type === "compaction"));
    const inferenceInput = JSON.stringify(f.calls.at(-1).body.input);
    if (fallback === "summary") assert.doesNotMatch(inferenceInput, /sealed-prefix/);
    else assert.deepEqual(f.calls.at(-1).body.input[0], f.summaries[0].body.input.find((item) => item.type === "compaction"));
    assert.match(inferenceInput, fallback === "summary" ? /Historical task summary/ : /original_messages_json/);
    assert.match(inferenceInput, /original turn 16/);
    const attempts = f.compactions.length;
    await f.restart();
    await request(history(17));
    assert.equal(f.compactions.length, attempts, "reuse the completed fallback prefix after restart");
    assert.equal(f.summaries.length, 1);
  }
});

test("Responses summary fallback honors an external summarizer and isolates its credentials", async (t) => {
  const f = await fixture(t, { summary: { provider: "summary-fixture", model: "small" } });
  f.failCompaction(); f.failCompactEndpoint();
  await f.turn({ input: loopHistory(), store: false });
  assert.equal(f.summaries[0].authorization, "Bearer separate-summary-key");
  assert.equal(f.summaries[0].body.model, "small");
  assert.equal(f.calls.at(-1).authorization, "Bearer tenant-a");
});

test("Responses model compaction sends the previous summary and new turns to an external model", async (t) => {
  const f = await fixture(t, { compactionMode: "model", sessionRotationFormat: "off", stateful: { maxRequests: 1 },
    summary: { provider: "summary-fixture", model: "small" } });
  const input = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  for (const count of [5, 9]) {
    await f.turn({ input: input.slice(0, count), store: false }, { headers: { "session-id": "external-summary" } });
  }
  const history = JSON.parse(f.summaries[1].body.messages[1].content);
  assert.deepEqual(history, [...f.calls[0].body.input, ...input.slice(5, 8)]);
});

test("external summary errors redact the target credential and preserve pack fallback", async (t) => {
  for (const enablePack of [false, true]) {
    const f = await fixture(t, { enablePack, summary: { provider: "summary-fixture" } });
    f.failCompaction(); f.failCompactEndpoint(); f.failSummary("service rejected separate-summary-key");
    const response = await f.request({ input: loopHistory(), store: false });
    const text = await response.text();
    assert.doesNotMatch(text, /separate-summary-key/);
    assert.equal(response.status, enablePack ? 200 : 422, text);
    if (!enablePack) assert.equal(JSON.parse(text).error.attempts.at(-1).method, "summary");
    else assert.match(JSON.stringify(f.calls.at(-1).body.input), /original_messages_json/);
  }
});

test("all failed compaction methods return explicit sanitized errors without inference or durable mapping", async (t) => {
  const f = await fixture(t, { enablePack: false });
  f.failCompaction(); f.failCompactEndpoint(); f.failSummary("summary unavailable; Bearer tenant-a; sk-test-secret");
  const opts = { headers: { "session-id": "failed-session" } };
  const response = await f.request({ input: loopHistory(), prompt_cache_key: "failed-session", store: false, stream: true }, opts);
  assert.equal(response.status, 422);
  const text = await response.text(), { error } = JSON.parse(text);
  assert.equal(error.code, "compaction_failed");
  assert.deepEqual(error.attempts.map((a) => [a.method, a.status]), [["compaction_trigger", 503], ["/responses/compact", 429], ["summary", 503]]);
  assert.match(error.message, /trigger unavailable/); assert.match(error.message, /compact endpoint unavailable/); assert.match(error.message, /summary unavailable/);
  assert.doesNotMatch(text, /tenant-a|sk-test-secret/);
  assert.equal(f.calls.length, 0);
  await f.restart();
  await f.turn({ input: "small retry", prompt_cache_key: "failed-session", store: false }, opts);
  assert.equal(f.calls.at(-1).sessionId, "failed-session");
});

test("a failed conversation compaction leaves no pending journal or shadow alias", async (t) => {
  const f = await fixture(t, { enablePack: false });
  const first = await f.turn({ conversation: "conv_client", input: "first" });
  await f.turn({ conversation: "conv_client", input: "second" });
  f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
  const response = await f.request({ conversation: "conv_client", input: "third" });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error.code, "compaction_failed");
  assert.equal(f.calls.length, 2); assert.equal(f.conversations.size, 1);
  await f.restart();
  const result = await f.request(undefined, { path: `/responses/${first.id}`, method: "GET" });
  assert.equal(result.status, 200);
  const again = await f.request({ conversation: "conv_client", input: "retry third" });
  assert.equal(again.status, 422);
  assert.equal((await again.json()).error.code, "compaction_failed", "Failure must not become an ambiguous-conversation error");
});

test("pending function calls and current outputs stay together when resetting a chain", async (t) => {
  const f = await fixture(t, { maxMessages: 4 });
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id, metadata: { tool: true } });
  await f.turn({ previous_response_id: b.id, input: [{ type: "function_call_output", call_id: "active_call", output: "tool result" }] });
  const outgoing = f.calls.at(-1).body;
  assert.equal(outgoing.previous_response_id, undefined);
  assert.equal(outgoing.input[0].type, "compaction");
  assert.equal(outgoing.input.at(-2).type, "function_call");
  assert.equal(outgoing.input.at(-1).type, "function_call_output");
});

test("overlapping provider hosts serialize the same conversation using shared durable state", async (t) => {
  const f = await fixture(t);
  const second = await f.secondOwner();
  t.after(() => second.close());
  const unknown = await f.request({ previous_response_id: "resp_unknown", input: "next" });
  assert.equal(unknown.status, 409);
  assert.equal((await unknown.json()).error.code, "unknown_response_chain");
  assert.equal(f.calls.length, 0);
  await f.turn({ conversation: "conv_client", input: "first" });
  await f.turn({ conversation: "conv_client", input: "second" });
  const a = f.turn({ conversation: "conv_client", input: "third", metadata: { delay: 40 } });
  await new Promise((r) => setTimeout(r, 10));
  const b = second.fetch("limited", f.upstreamURL, {
    method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" },
    body: JSON.stringify({ model: "test", conversation: "conv_client", input: "fourth" }),
  }).then(async (response) => { assert.equal(response.status, 200); return response.json(); });
  await Promise.all([a, b]);
  assert.equal(f.compactions.length, 1);
  assert.match(JSON.stringify(f.calls.at(-1).history), /third/);
  assert.equal(f.calls.at(-1).body.input.at(-1).content, "fourth");
});

test("model summaries work for server chains without leaking inference credentials", async (t) => {
  const f = await fixture(t, { summary: { provider: "summary-fixture", model: "small" } }); f.failCompaction(); f.failCompactEndpoint();
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  await f.turn({ input: "third", previous_response_id: b.id });
  assert.equal(f.summaries.length, 1);
  assert.equal(f.summaries[0].authorization, "Bearer separate-summary-key");
  assert.match(JSON.stringify(f.calls.at(-1).body.input), /Historical task summary/);
  assert.equal(f.calls.at(-1).authorization, "Bearer tenant-a");
});

test("failed inference after pack rotation leaves the old conversation mapping intact", async (t) => {
  const f = await fixture(t); f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
  await f.turn({ conversation: "conv_client", input: "first" });
  await f.turn({ conversation: "conv_client", input: "second" });
  const rejected = await f.request({ conversation: "conv_client", input: "rejected third", metadata: { reject: true } });
  assert.equal(rejected.status, 400);
  await f.restart();
  const retried = await f.turn({ conversation: "conv_client", input: "new third" });
  assert.equal(retried.conversation.id, "conv_client");
  assert.match(JSON.stringify(f.calls.at(-1).body.input), /first/);
  assert.match(JSON.stringify(f.calls.at(-1).body.input), /second/);
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1).body.input), /rejected third/);
});

test("ambiguous conversation attempts remain blocked across restart rather than silently repeating", async (t) => {
  const f = await fixture(t);
  const first = await f.request({ conversation: "conv_client", input: "first", metadata: { breakBeforeID: true } });
  assert.equal(first.status, 502);
  assert.equal(f.calls.length, 1, "upstream received the request before its connection was lost");
  await f.restart();
  const next = await f.request({ conversation: "conv_client", input: "next" });
  assert.equal(next.status, 409);
  assert.equal((await next.json()).error.code, "ambiguous_conversation_request");
  assert.equal(f.calls.length, 1);
});

test("upstream gateway errors retain the ambiguous conversation journal across restart", async (t) => {
  for (const status of [502, 408]) {
    const f = await fixture(t);
    const failed = await f.request({ conversation: "conv_client", input: "first", metadata: { reject: status } });
    assert.equal(failed.status, status);
    await failed.text();
    await f.restart();
    const next = await f.request({ conversation: "conv_client", input: "retry" });
    assert.equal(next.status, 409);
    assert.equal((await next.json()).error.code, "ambiguous_conversation_request");
    assert.equal(f.calls.length, 1);
  }
});

test("background execution is rejected explicitly, and store:false responses have no durable chain", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request({ input: "background", background: true })).status, 400);
  const first = await f.turn({ input: "not stored", store: false });
  const next = await f.request({ previous_response_id: first.id, input: "next" });
  assert.equal(next.status, 409);
  assert.equal(f.calls.length, 1);
});

function timedUpstream(parts: { gap?: number; text: string }[], { type = "text/event-stream", onCancel = () => {} } = {}) {
  let index = 0, timer: NodeJS.Timeout, release: () => void, cancelled = false;
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async pull(sink) {
      const part = parts[index++];
      if (!part) { sink.close(); return; }
      if (part.gap) {
        const pause = Promise.withResolvers<void>();
        release = pause.resolve;
        // The fixture must share the transport's real socket and idle-deadline clock.
        timer = setTimeout(release, part.gap);
        await pause.promise;
      }
      if (!cancelled) sink.enqueue(encoder.encode(part.text));
    },
    cancel() { cancelled = true; clearTimeout(timer); release?.(); onCancel(); },
  }, { highWaterMark: 0 }), { headers: { "content-type": type } });
}

const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const streamEvents = (text: string): JsonObject[] => text.split(/\r?\n/).filter((line) => line.startsWith("data: ") && line !== "data: [DONE]").map((line) => JSON.parse(line.slice(6)));

function internalStage(url: string | URL | Request, body: JsonObject): Stage | undefined {
  if (body?.input?.at(-1)?.type === "compaction_trigger") return "native";
  if (String(url).endsWith("/compact")) return "compact";
  if (body?.input?.[0]?.content?.startsWith?.(summaryPromptStart)) return "summary";
}

function internalParts(stage: Stage, gaps: number[]) {
  const output = stage === "summary" ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Historical task summary." }] }]
    : [{ type: "compaction", encrypted_content: "sealed-progress-prefix" }];
  if (stage === "compact") return [...gaps.slice(0, -1).map((gap) => ({ gap, text: " " })),
    { gap: gaps.at(-1), text: JSON.stringify({ object: "response.compaction", output }) }];
  return [...gaps.slice(0, -1).map((gap) => ({ gap, text: sse({ type: "response.output_text.delta", delta: "private internal progress" }) })),
    { gap: gaps.at(-1), text: sse({ type: "response.completed", response: { id: "resp_internal_progress", status: "completed", output } }) }];
}

for (const stage of ["native", "compact", "summary"] as const) for (const stalled of [false, true]) {
  test(`${stage} timeout measures upstream silence, not total duration (stalled=${stalled})`, async (t) => {
    let cancelled = false;
    const f = await fixture(t, { maxMessages: 8, enablePack: false, stateful: { timeoutMs: 0 },
      responses: { timeoutMs: 120 }, summary: { timeoutMs: 120 } }, (url, init) => {
      const current = internalStage(url, JSON.parse(init.body as string));
      if (!current) return fetch(url, init);
      if (current !== stage) return new Response(null, { status: 503 });
      return timedUpstream(internalParts(stage, stalled ? [0, 200] : [30, 30, 30, 30, 30, 30]), {
        type: stage === "compact" ? "application/json" : "text/event-stream", onCancel: () => { cancelled = true; },
      });
    });
    const response = await f.request({ input: loopHistory() });
    if (stalled) {
      assert.equal(response.status, 422);
      const { error } = await response.json();
      assert.ok(error.attempts.some((attempt) => /timed out/.test(attempt.message)));
      assert.equal(cancelled, true, "a timed-out body is cancelled after headers have arrived");
      assert.equal(f.calls.length, 0);
    } else {
      assert.equal(response.status, 200, await response.text());
      assert.equal(f.calls.length, 1, "the entire internal response was parsed before inference");
    }
  });
}

for (const stage of ["native", "summary"] as const) {
  test(`${stage} finishes at a split terminal SSE frame even when HTTP stays open`, async (t) => {
    let cancelled = false;
    const f = await fixture(t, { maxMessages: 8, enablePack: false,
      responses: { enabled: stage === "native", timeoutMs: 200 }, summary: { enabled: stage === "summary", timeoutMs: 200 } }, (url, init) => {
      const current = internalStage(url, JSON.parse(init.body as string));
      if (!current) return fetch(url, init);
      assert.equal(current, stage);
      const terminal = internalParts(stage, [0])[0].text.replaceAll("\n", "\r\n");
      return timedUpstream([{ text: terminal.slice(0, -1) }, { text: "\n" }, { gap: 10000, text: "" }],
        { type: "application/json", onCancel: () => { cancelled = true; } });
    });
    await f.turn({ input: loopHistory() });
    assert.equal(cancelled, true);
    assert.equal(f.calls.length, 1);
  });
}

test("silent compression attempts each start a fresh request idle window", async (t) => {
  const stages: Stage[] = [];
  const f = await fixture(t, { maxMessages: 8, enablePack: false, stateful: { timeoutMs: 210 },
    responses: { timeoutMs: 140 }, summary: { timeoutMs: 140 } }, (url, init) => {
    const stage = internalStage(url, JSON.parse(init.body as string));
    if (!stage) return fetch(url, init);
    stages.push(stage);
    if (stage !== "summary") return new Promise(() => {});
    return timedUpstream(internalParts(stage, [0]));
  });
  await f.turn({ input: loopHistory() });
  assert.deepEqual(stages, ["native", "compact", "summary"]);
});

test("request timeout stops compaction without reporting unattempted methods or packing", async (t) => {
  const events = captureDiagnostics(t);
  const stages: Stage[] = [];
  const f = await fixture(t, { maxMessages: 8, diagnostics: true, stateful: { timeoutMs: 120 } }, (url, init) => {
    stages.push(internalStage(url, JSON.parse(init.body as string)));
    return new Promise(() => {});
  });
  const response = await f.request({ input: loopHistory() });
  assert.equal(response.status, 502);
  const error = (await response.json()).error;
  assert.equal(error.code, "session_transport_error");
  assert.equal(error.reason, "TIMEOUT");
  assert.deepEqual(stages, ["native"]);
  const attempts = events.filter((event) => event.event === "compaction_attempt_failed");
  assert.deepEqual(attempts.map((event) => [event.method, event.reason]), [["compaction_trigger", "request_timeout"]]);
  assert.ok(attempts[0].durationMs > 0 && attempts[0].elapsedMs >= attempts[0].durationMs);
});

test("a client that cancels a pending request is reported as cancelled, not as an upstream failure", async (t) => {
  const f = await fixture(t, {}, () => new Promise(() => {}));
  const controller = new AbortController();
  const pending = f.request({ input: "hello" }, { signal: controller.signal });
  controller.abort();
  const error = (await (await pending).json()).error;
  assert.equal(error.code, "session_transport_error");
  assert.equal(error.reason, "CANCELLED");
});

test("top-level streaming timeout renews for each upstream event", async (t) => {
  const reply = { id: "resp_long_stream", status: "completed", output: [] };
  const f = await fixture(t, { stateful: { timeoutMs: 100 } }, () => timedUpstream([
    { text: sse({ type: "response.created", response: { ...reply, status: "in_progress" } }) },
    ...Array.from({ length: 6 }, () => ({ gap: 25, text: sse({ type: "response.in_progress" }) })),
    { text: sse({ type: "response.completed", response: reply }) },
  ]));
  const response = await f.request({ input: "hello", stream: true });
  assert.equal(response.status, 200);
  assert.equal(streamEvents(await response.text()).at(-1).type, "response.completed");
});

test("a single over-limit upstream event gap aborts the client stream", async (t) => {
  const f = await fixture(t, { stateful: { timeoutMs: 100 } });
  const response = await f.request({ input: "hello", stream: true, metadata: { delayFinal: 200 } });
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /response.created/);
  await assert.rejects(async () => { while (!(await reader.read()).done) {} });
});

test("incomplete SSE fragments do not renew the upstream event deadline", async (t) => {
  let cancelled = false;
  const f = await fixture(t, { stateful: { timeoutMs: 100 } }, () => timedUpstream([
    { text: "data: {" }, ...Array.from({ length: 8 }, () => ({ gap: 25, text: " " })), { text: "}\n\n" },
  ], { onCancel: () => { cancelled = true; } }));
  const response = await f.request({ input: "hello", stream: true });
  await assert.rejects(() => response.text());
  assert.equal(cancelled, true);
});

test("top-level timeout still covers JSON body reads after fetch headers", async (t) => {
  let cancelled = false;
  const f = await fixture(t, { stateful: { timeoutMs: 100 } }, () => timedUpstream([
    { text: "{" }, { gap: 200, text: '"id":"resp_late","status":"completed","output":[]}' },
  ], { type: "application/json", onCancel: () => { cancelled = true; } }));
  const response = await f.request({ input: "hello" });
  assert.equal(response.status, 502);
  assert.equal(cancelled, true);
});

test("zero request and compaction timeouts allow a long silent body gap", async (t) => {
  const f = await fixture(t, { maxMessages: 8, stateful: { timeoutMs: 0 }, responses: { timeoutMs: 0 } }, (url, init) =>
    internalStage(url, JSON.parse(init.body as string)) === "native" ? timedUpstream(internalParts("native", [0, 160])) : fetch(url, init));
  assert.equal((await f.request({ input: loopHistory() })).status, 200);
});

for (const stage of ["native", "summary"] as const) {
  test(`client receives empty deltas during internal ${stage} progress, with a recoverable response ID`, async (t) => {
    const f = await fixture(t, { maxMessages: 8, compactionNotice: stage === "native" }, (url, init) => {
      const current = internalStage(url, JSON.parse(init.body as string));
      if (!current) return fetch(url, init);
      if (current !== stage) return new Response(null, { status: 503 });
      return timedUpstream(internalParts(stage, [0, 0, 60]));
    });
    const response = await f.request({ input: loopHistory(), stream: true });
    const reader = response.body.getReader();
    let text = new TextDecoder().decode((await reader.read()).value);
    const first = streamEvents(text), delta = first.find((event) => event.type === "response.output_text.delta");
    assert.equal(delta.delta, "");
    assert.equal(f.calls.length, 0, "the client sees progress before internal compression has completed");
    for (;;) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); }
    assert.doesNotMatch(text, /private internal progress|Historical task summary/);
    const events = streamEvents(text), reply = events.at(-1).response;
    assert.equal(events.filter((event) => event.type === "response.created").length, 1);
    assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, index) => index));
    assert.equal(reply.id, first[0].response.id);
    assert.equal(reply.output[0].id, delta.item_id);
    assert.equal(reply.output[0].content[0].text, "");
    assert.equal(events.filter((event) => event.type === "response.output_item.added" && event.item.id === delta.item_id).length, 1);
    assert.ok(events.some((event) => event.type === "response.content_part.done" && event.item_id === delta.item_id));
    await f.restart();
    assert.deepEqual(await (await f.request(undefined, { path: `/responses/${reply.id}`, method: "GET" })).json(), reply);
    await f.turn({ previous_response_id: reply.id, input: "continue" });
    assert.ok(f.calls.at(-1).body.input.every((item) => item.id !== delta.item_id), "the empty keepalive item is not persisted as history");
  });
}

test("silent summary sends periodic empty deltas without renewing its deadline", { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers<AbortSignal>();
  const f = await fixture(t, { maxMessages: 8, responses: { enabled: false }, enablePack: false,
    summary: { timeoutMs: 35000 } }, (_url, init) => {
    started.resolve(init.signal);
    return new Promise(() => {});
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = f.request({ input: loopHistory(), stream: true });
  const signal = await started.promise;
  t.mock.timers.tick(15000);
  const reader = (await result).body.getReader();
  const next = async () => streamEvents(new TextDecoder().decode((await reader.read()).value)).at(-1);
  assert.equal((await next()).delta, "");
  await new Promise(setImmediate);
  t.mock.timers.tick(15000);
  assert.equal((await next()).delta, "");
  t.mock.timers.tick(5000);
  assert.equal(signal.aborted, true);
  assert.equal((await next()).response.error.code, "compaction_failed");
  assert.equal((await reader.read()).done, true);
});

test("a prefixed Responses stream ends with a sanitized SSE error on inference rejection", async (t) => {
  const diagnostics = captureDiagnostics(t);
  const f = await fixture(t, { maxMessages: 8, compactionNotice: true, diagnostics: true }, (url, init) => {
    if (internalStage(url, JSON.parse(init.body as string))) return fetch(url, init);
    return Response.json({ error: { code: "private-upstream-code", message: "Bad gateway: Bearer tenant-a" } }, { status: 502 });
  });
  const response = await f.request({ input: loopHistory(), stream: true });
  const text = await response.text(), events = streamEvents(text), failure = events.at(-1);
  assert.match(text, /event: error\ndata: .*\n\n$/);
  assert.doesNotMatch(text, /tenant-a|response\.completed/);
  assert.equal(failure.type, "error");
  assert.equal(failure.code, "private-upstream-code");
  assert.equal(failure.status, 502);
  assert.match(failure.message, /Bad gateway/);
  assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, index) => index));
  assert.ok(diagnostics.some((entry) => entry.event === "inference_rejected" && entry.status === 502));
  assert.doesNotMatch(JSON.stringify(diagnostics), /tenant-a|Bad gateway|private-upstream-code/);
});

test("empty client progress cannot extend a stalled internal upstream deadline", async (t) => {
  let cancelled = false;
  const f = await fixture(t, { maxMessages: 8, enablePack: false, stateful: { timeoutMs: 0 }, responses: { timeoutMs: 120 } }, (url, init) => {
    const current = internalStage(url, JSON.parse(init.body as string));
    if (current === "native") return timedUpstream(internalParts("native", [0, 220]), { onCancel: () => { cancelled = true; } });
    return new Response(null, { status: 503 });
  });
  const response = await f.request({ input: loopHistory(), stream: true });
  const reader = response.body.getReader();
  const progress = streamEvents(new TextDecoder().decode((await reader.read()).value));
  assert.equal(progress.at(-1).delta, "");
  const failure = streamEvents(new TextDecoder().decode((await reader.read()).value)).at(-1);
  assert.equal(failure.type, "response.failed");
  assert.equal(failure.sequence_number, progress.at(-1).sequence_number + 1);
  assert.equal(failure.response.id, progress[0].response.id);
  assert.equal(failure.response.status, "failed");
  assert.equal(failure.response.error.code, "compaction_failed");
  assert.equal(failure.response.error.attempts[0].code, "TimeoutError");
  assert.equal((await reader.read()).done, true);
  assert.equal(cancelled, true);
});

test("external cancellation aborts an internal body even with every timeout disabled", async (t) => {
  let cancelled = false;
  const abort = new AbortController();
  const f = await fixture(t, { maxMessages: 8, stateful: { timeoutMs: 0 }, responses: { timeoutMs: 0 } }, () =>
    timedUpstream(internalParts("native", [0, 10000]), { onCancel: () => { cancelled = true; } }));
  const response = await f.request({ input: loopHistory(), stream: true }, { signal: abort.signal });
  const reader = response.body.getReader();
  await reader.read(); abort.abort();
  await assert.rejects(() => reader.read());
  assert.equal(cancelled, true);
});

async function messageTransport(t: test.TestContext, protocol: Exclude<Protocol, "responses">, policy: Policy, fetchImpl: TransportFetch, summaryProviders: Record<string, ProviderConfig> = {}) {
  const root = await mkdtemp(join(tmpdir(), "magpie-message-progress-test-"));
  const url = `https://upstream.test/v1/${protocol === "chat" ? "chat/completions" : "messages"}`;
  const proxy = await createSessionTransport({ providers: { limited: { protocol, ...policy, stateful: { enabled: true, url, timeoutMs: 0 } } } }, { stateDir: root, fetchImpl, summaryProviders });
  t.after(async () => { await proxy.close(); await rm(root, { recursive: true, force: true }); });
  return (body: JsonObject) => proxy.fetch("limited", url, { method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" }, body: JSON.stringify({ model: "test", ...body }) });
}

for (const protocol of ["chat", "anthropic"] as const) {
  test(`${protocol} messages are normalized before compaction and forwarding`, async (t) => {
    for (const maxMessages of [3, undefined]) {
      const calls: JsonObject[] = [];
      const request = await messageTransport(t, protocol, { maxMessages }, (_url, init) => {
        calls.push(JSON.parse(init.body as string));
        return Response.json(protocol === "chat" ? { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }] }
          : { type: "message", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" });
      });
      const response = await request({ messages: [{ role: "user", content: "first" }, { role: "assistant", content: " " },
        { role: "user", content: [] }, { role: "assistant", content: [{ type: "text", text: "" }] }, { role: "user", content: "last" }] });
      assert.equal(response.status, 200, await response.text());
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].messages, [{ role: "user", content: "first" }, { role: "user", content: "last" }]);
    }
  });

  test(`${protocol} summary progress uses a single valid empty-delta lifecycle`, async (t) => {
    let inferenceStarted = false;
    const request = await messageTransport(t, protocol, { maxMessages: 4 }, (_url, init) => {
      const body = JSON.parse(init.body as string);
      const summary = (protocol === "chat" ? body.messages[0]?.content : body.system)?.startsWith?.(summaryPromptStart);
      if (summary) {
        const value = protocol === "chat" ? { choices: [{ finish_reason: "stop", message: { content: "Historical task summary." } }] }
          : { content: [{ type: "text", text: "Historical task summary." }], stop_reason: "end_turn" };
        return timedUpstream([{ text: "{" }, { gap: 60, text: JSON.stringify(value).slice(1) }], { type: "application/json" });
      }
      inferenceStarted = true;
      const events: JsonObject[] = protocol === "chat" ? [{ id: "chatcmpl_actual", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "answer" }, finish_reason: null }] },
        { id: "chatcmpl_actual", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
        : [{ type: "message_start", message: { id: "msg_actual", usage: { input_tokens: 7, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer" } }, { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" }];
      return timedUpstream([{ text: events.map((event) => `${protocol === "anthropic" ? `event: ${event.type}\n` : ""}${sse(event)}`).join("")
        + (protocol === "chat" ? "data: [DONE]\n\n" : "") }]);
    });
    const response = await request({ messages: Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` })), stream: true });
    const reader = response.body.getReader();
    let text = new TextDecoder().decode((await reader.read()).value);
    assert.equal(inferenceStarted, false);
    for (;;) { const part = await reader.read(); if (part.done) break; text += new TextDecoder().decode(part.value); }
    const events = streamEvents(text);
    assert.doesNotMatch(text, /Historical task summary/);
    if (protocol === "chat") {
      assert.equal(events[0].choices[0].delta.content, "");
      assert.equal(new Set(events.map((event) => event.id)).size, 1);
      assert.equal(events.at(-1).choices[0].finish_reason, "stop");
      assert.ok(text.endsWith("data: [DONE]\n\n"));
    } else {
      assert.deepEqual(events.map((event) => event.type), ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
        "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
      assert.equal(events[2].delta.text, "");
      assert.equal(events[3].delta.text, "");
      assert.equal(events[5].index, 1);
      assert.equal(events[6].delta.text, "answer");
      assert.equal(events.at(-2).usage.input_tokens, 7);
    }
  });
}
for (const stalled of [false, true]) {
  test(`a separate summary provider timeout also measures body-event silence (stalled=${stalled})`, async (t) => {
    let inferenceStarted = false;
    const request = await messageTransport(t, "chat", { maxMessages: 4, enablePack: false, summary: { provider: "remote", timeoutMs: 0 } }, (url) => {
      const value = { choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary or answer" } }] };
      if (String(url).includes("summary.test")) return timedUpstream([
        ...(stalled ? [0] : [30, 30, 30, 30, 30]).map((gap) => ({ gap, text: " " })),
        { gap: stalled ? 200 : 30, text: JSON.stringify(value) },
      ], { type: "application/json" });
      inferenceStarted = true;
      return Response.json(value);
    }, { remote: { protocol: "chat", baseURL: "https://summary.test/v1", key: "summary-key", models: ["small"], timeoutMs: 120 } });
    const response = await request({ messages: Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", content: `turn ${index}` })) });
    assert.equal(response.status, stalled ? 422 : 200, await response.text());
    assert.equal(inferenceStarted, !stalled);
  });
}

test("native trigger first-event timeout leaves time to try standalone compact and inference", async (t) => {
  const f = await fixture(t, { responses: { timeoutMs: 20 } });
  f.delayCompaction(100);
  const a = await f.turn({ input: "first" });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  const c = await f.turn({ input: "third", previous_response_id: b.id });
  assert.equal(c.previous_response_id, b.id);
  assert.equal(f.compactEndpoints.length, 1);
  assert.ok(f.calls.at(-1).body.input.some((x) => x.type === "compaction"));
});

test("native chain resets replay developer messages from the compacted history", async (t) => {
  const f = await fixture(t, { maxMessages: 5 });
  const a = await f.turn({ input: [{ role: "user", content: "first" }, { role: "developer", content: "Keep this developer constraint." }] });
  const b = await f.turn({ input: "second", previous_response_id: a.id });
  await f.turn({ input: "third", previous_response_id: b.id });
  assert.equal(f.calls.at(-1).body.input[0].type, "compaction");
  assert.equal(f.calls.at(-1).body.input[1].role, "developer");
  assert.equal(f.calls.at(-1).body.input[1].content, "Keep this developer constraint.");
});


test("cancelling a streamed conversation releases the transaction and the next request recovers its journal", async (t) => {
  const f = await fixture(t);
  const response = await f.request({ conversation: "conv_client", input: "first", stream: true, metadata: { delayFinal: 100 } });
  const reader = response.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /response.created/);
  const next = f.turn({ conversation: "conv_client", input: "second" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.calls.length, 1);
  await reader.cancel();
  assert.equal((await next).conversation.id, "conv_client");
  assert.match(JSON.stringify(f.calls.at(-1).history), /first/);
});

test("aborting an unconsumed stream releases its session lock", async (t) => {
  const f = await fixture(t);
  const abort = new AbortController();
  const response = await f.request({ conversation: "conv_client", input: "first", stream: true }, { signal: abort.signal });
  // Headers arrive before events. Even a caller that reads nothing must be
  // able to cancel while the writer is waiting for downstream backpressure.
  abort.abort();
  await assert.rejects(() => response.text());
  const next = await f.request({ conversation: "conv_client", input: "second" });
  // If no response.created reached the journal, the outcome stays ambiguous.
  assert.ok([200, 409].includes(next.status)); await next.text();
});

function loopHistory(n = 8): JsonObject[] {
  return [{ role: "user", content: "Finish the coding task." }, ...Array.from({ length: n }, (_, i) => [
    { type: "function_call", call_id: `call_${i}`, name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: `call_${i}`, output: `result ${i}` },
  ]).flat()];
}

for (const [kind, policy, failNative, expected] of [
  ["summary", {}, true, "上下文已摘要到"],
  ["forced native", { maxRetainedRatio: 0.125 }, false, "上下文已强制压缩到"],
  ["forced summary", { maxRetainedRatio: 0.125 }, true, "上下文已强制摘要到"],
] as const) for (const streaming of [false, true]) {
  test(`notice identifies ${kind} (stream=${streaming})`, async (t) => {
    const f = await fixture(t, { maxMessages: 8, compactionNotice: true, ...policy });
    if (failNative) { f.failCompaction(); f.failCompactEndpoint(); }
    const response = await f.request({ input: loopHistory(), store: false, stream: streaming });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, new RegExp(`${expected} ${f.calls.at(-1).body.input.length} 条消息。`));
  });
}

test("forced conversation compaction keeps the instruction even when extra input is disabled", async (t) => {
  const f = await fixture(t, { maxMessages: 8, maxRetainedRatio: 0.125, postCompactionInput: false });
  f.conversations.set("conv_client", loopHistory(8).map((item, index) => ({ ...item, id: `item_${index}` })));
  await f.turn({ conversation: "conv_client", input: "Newest instruction" });
  assert.equal(f.compactions.length, 1);
  assert.doesNotMatch(JSON.stringify(f.compactions[0].input), /Newest instruction/);
  const sent = f.calls.at(-1).body;
  assert.deepEqual(sent.input, [{ role: "user", content: "Newest instruction" }]);
  assert.equal(f.calls.at(-1).history.filter((item) => item.content === "Newest instruction").length, 1);
  assert.ok(f.calls.at(-1).history.some((item) => item.type === "compaction"));
});

test("full-history Codex tool loops continue beyond 100 model turns with bounded native requests", async (t) => {
  const f = await fixture(t, { maxMessages: 80 });
  f.setModelTurnLimit(100);
  const input: JsonObject[] = [{ role: "user", content: "Finish the coding task." }];
  for (let i = 0; i < 130; i++) {
    const reply = await f.turn({ input, store: false, metadata: { tool: true } });
    assert.ok(f.calls.at(-1).body.input.length <= 80);
    input.push(...reply.output, { type: "function_call_output", call_id: "active_call", output: `step ${i}` });
  }
  assert.equal(f.calls.length, 130);
  assert.ok(f.compactions.length >= 2 && f.compactions.length < 8);
  assert.ok(f.compactions.slice(1).every((p) => p.input.some((i) => i.type === "compaction")));
  assert.ok(f.calls.every((call) => call.sessionId === undefined));
  assert.ok(f.compactions.every((call) => call.sessionId === undefined));
});

test("diagnostics records cache and blank message shapes without conversation contents or credentials", async (t) => {
  const events = captureDiagnostics(t);
  const f = await fixture(t, { maxMessages: 8, diagnostics: true });
  const input = loopHistory();
  input[0].content = "private-message-example";
  input.push({ type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: " " }] });
  const first = await f.turn({ input, store: false, metadata: { tool: true } }, { headers: { "session-id": "private-session-example" } });
  await f.turn({ input: [...input, ...first.output, { type: "function_call_output", call_id: "active_call", output: "private-tool-example" }], store: false }, { headers: { "session-id": "private-session-example" } });
  assert.doesNotMatch(JSON.stringify(events), /private-message-example|private-tool-example|private-session-example|tenant-a/);
  assert.ok(!(await readdir(f.root)).includes("diagnostics.jsonl"));
  const plans = events.filter((event) => event.event === "planning");
  assert.equal(plans.length, 2);
  assert.equal(plans[0].compressionRequired, true);
  assert.equal(plans[0].cache.matchedPrefix, 0);
  assert.ok(plans[0].incoming.items.every((item) => !item.blankText));
  assert.equal(plans[1].cache.matchedPrefix, f.compactions[0].input.length - 1);
  assert.equal(plans[1].compressionRequired, false);
  assert.ok(events.some((event) => event.event === "compaction_completed" && event.method === "compaction"));
  assert.ok(events.some((event) => event.event === "inference_completed" && event.output.items.some((item) => item.type === "function_call")));
});

test("diagnostic logging is disabled by default", async (t) => {
  const events = captureDiagnostics(t);
  const f = await fixture(t);
  await f.turn({ input: "hello", store: false });
  assert.deepEqual(events, []);
});

test("concurrent diagnostics identify each request in the shared host log", async (t) => {
  const events = captureDiagnostics(t);
  const f = await fixture(t, { diagnostics: true });
  const second = await f.secondOwner();
  try {
    const [, response] = await Promise.all([f.turn({ input: "first", store: false }),
      second.fetch("limited", f.upstreamURL, { method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" },
        body: JSON.stringify({ model: "test", input: "second", store: false }) })]);
    assert.equal(response.status, 200, await response.text());
    assert.ok(events.every((entry) => entry.provider === "limited" && entry.protocol === "responses"));
    assert.equal(new Set(events.filter((entry) => entry.event === "inference_completed").map((entry) => entry.requestId)).size, 2);
  } finally { await second.close(); }
});

test("diagnostic settings do not invalidate history cache keys", () => {
  const input = loopHistory();
  assert.deepEqual(historyPrefixHash({ model: "test" }, input, { maxMessages: 8 }),
    historyPrefixHash({ model: "test" }, input, { maxMessages: 8, diagnostics: true }));
});

test("Responses summary prefixes treat omitted and null reasoning content as equivalent", () => {
  function keys(item: JsonObject) {
    const body = { model: "test", input: [item, { role: "assistant", content: "Mock reply" }] };
    const original = structuredClone(body);
    const prefixes = historyPrefixHash(body, body.input, { maxMessages: 8 });
    assert.deepEqual(body, original);
    return prefixes;
  }

  const reasoning = { type: "reasoning", summary: [], encrypted_content: "mock-a" };
  const omitted = keys(reasoning);
  const message = { type: "message", role: "assistant" };
  assert.notDeepEqual(keys(message), keys({ ...message, content: null }));
  assert.notDeepEqual(omitted, keys({ ...reasoning, encrypted_content: "mock-b" }));
  assert.notDeepEqual(omitted, keys({ ...reasoning, content: [{ type: "reasoning_text", text: "Mock reasoning" }] }));
  assert.deepEqual(omitted, keys({ ...reasoning, content: null }));
});

test("compaction notice continues tool calls through repeated native compaction", async (t) => {
  const f = await fixture(t, { maxMessages: 16, compactionNotice: true });
  let input: JsonObject[] = [{ role: "user", content: "Finish the coding task." }];
  let notices = 0;
  for (let i = 0; i < 24; i++) {
    const reply = await f.turn({ input, store: false, metadata: { tool: true } });
    const notice = reply.output.find((item) => item.type === "message" && item.content?.some((part) => /^上下文已压缩到 \d+ 条消息。\n\n$/.test(part.text)));
    const call = reply.output.find((item) => item.type === "function_call");
    assert.ok(call, `tool call missing after model turn ${i}`);
    if (notice) notices++;
    input = [...input, ...reply.output, { type: "function_call_output", call_id: call.call_id, output: `step ${i}` }];
  }
  assert.ok(notices >= 2, "the loop should continue after multiple compactions");
  assert.ok(f.compactions.length >= 2);
  assert.ok(f.compactions.slice(1).every((request) => {
    const prior = request.input.findIndex((item) => item.type === "compaction");
    const nextBatch = request.input.slice(prior + 1, -1);
    return prior >= 0 && nextBatch.some((item) => item.type === "function_call")
      && nextBatch.some((item) => item.type === "function_call_output");
  }), "later native compactions should include the previous state and a completed new tool batch");
  assert.ok(f.calls.every((call) => call.body.input.length <= 16));
});

test("one tool continuation after maxMessages 80 compaction does not compact again", async (t) => {
  const f = await fixture(t, { maxMessages: 80, compactionNotice: true });
  // A recent user turn fits under the limit, but retains almost the entire
  // active tool loop unless the planner chooses a later safe tool boundary.
  const history = [{ role: "user", content: "Earlier request." }, ...loopHistory(40)];
  const first = await f.turn({ input: history, store: false, metadata: { tool: true } });
  assert.equal(f.compactions.length, 1);
  assert.ok(f.calls[0].body.input.length <= 40, "compaction should leave room for the tool loop to continue");
  assert.ok(first.output.some((item) => item.type === "message" && item.content?.some((part) => part.text?.includes("\n\n"))));
  const call = first.output.find((item) => item.type === "function_call");
  assert.ok(call);

  const continued = await f.turn({
    input: [...history, ...first.output, { type: "function_call_output", call_id: call.call_id, output: "one tool result" }],
    store: false, metadata: { tool: true },
  });
  assert.equal(f.compactions.length, 1, "one completed tool batch should fit in the headroom left by compaction");
  assert.ok(f.calls[1].body.input.length <= 80);
  assert.ok(f.calls[1].body.input.some((item) => item.type === "compaction"));
  assert.ok(continued.output.some((item) => item.type === "function_call"));
});

test("streamed stateless compaction survives restart and SDK envelope normalization", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  const input = loopHistory();
  const response = await f.request({ input, store: false, stream: true });
  const stream = await response.text();
  assert.match(stream, /response.completed/);
  const initial = f.compactions.length;
  await f.restart();
  // The SDK echoes the same semantic input with optional envelope fields.
  const replay: JsonObject[] = input.map((i, n) => ({ ...i, id: `sdk_${n}`, status: "completed" }));
  replay.push({ role: "assistant", content: "finished batch" }, { role: "user", content: "Continue." });
  await f.turn({ input: replay, store: false });
  assert.equal(f.compactions.length, initial, "reuses the existing compacted prefix");
  assert.equal(f.calls.at(-1).body.input[0].type, "compaction");
  assert.deepEqual(f.calls.at(-1).body.input.slice(-2), replay.slice(-2));
});

test("stateless cached compaction is isolated by credentials, model, configuration and changed input", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  const input = loopHistory();
  await f.turn({ input, store: false });
  for (const [body, opts] of [
    [{}, { key: "tenant-b" }], [{ model: "other" }, {}], [{ instructions: "new constraints" }, {}],
    [{ input: [{ ...input[0], content: "A different task." }, ...input.slice(1)] }, {}],
  ] as const) {
    const before = f.compactions.length;
    await f.turn({ input, store: false, ...body }, opts);
    assert.equal(f.compactions.length, before + 1, "must not reuse a mismatched cache entry");
    assert.equal(f.compactions.at(-1).input.some((i) => i.type === "compaction"), false);
  }
});

test("Codex TUI user agent reaches both native compaction and inference", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  const ua = "codex_cli_rs/0.172.0 (Windows; x86_64) WindowsTerminal";
  await f.turn({ input: loopHistory(), store: false }, { headers: { "user-agent": ua } });
  assert.equal(f.compactions.at(-1).userAgent, ua);
  assert.equal(f.calls.at(-1).userAgent, ua);
});

test("changing pack configuration does not reuse a cache under a different policy", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  const input = loopHistory();
  await f.turn({ input, store: false });
  f.failCompaction(); f.failCompactEndpoint(); f.failSummary();
  const packed = await f.secondOwner({ enablePack: false, maxMessages: 8 });
  t.after(() => packed.close());
  const response = await packed.fetch("limited", f.upstreamURL, {
    method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" },
    body: JSON.stringify({ model: "test", input, store: false }),
  });
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error.code, "compaction_failed");
  assert.equal(f.compactions.length, 2);
});

test("an oversized protected current batch returns an explicit compaction failure", async (t) => {
  const f = await fixture(t, { maxMessages: 4 });
  const input = loopHistory();
  const response = await f.request({ conversation: "conv_client", input });
  assert.equal(response.status, 422);
  const { error } = await response.json();
  assert.equal(error.code, "compaction_failed");
  assert.equal(error.attempts.length, 4);
  assert.ok(error.attempts.every((a) => a.code === "no_safe_cut"));
  assert.equal(f.compactions.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.conversations.size, 1, "No shadow conversation is created on failure");
});

test("mapped request replaces session markers together while preserving payloads and request IDs", () => {
  const headers = new Headers({ "session-id": "old", session_id: "old", "thread-id": "old", "x-session-id": "old",
    "x-codex-turn-state": "old-sticky-state", "x-client-request-id": "request-123", authorization: "Bearer tenant-a" });
  const body = { prompt_cache_key: "old", session_id: "old", conversation_id: "old", metadata: { session_id: "old", other: "preserve" },
    input: [{ role: "user", content: "Keep the actual task." }], previous_response_id: "resp_actual" };
  const original = structuredClone(body);
  const result = mappedRequest(headers, body, "new-generation");
  for (const name of ["session-id", "session_id", "thread-id", "x-session-id"]) assert.equal(result.headers.get(name), "new-generation");
  assert.equal(result.headers.has("x-codex-turn-state"), false);
  assert.equal(result.headers.get("x-client-request-id"), "request-123");
  assert.equal(result.headers.get("authorization"), "Bearer tenant-a");
  assert.equal(result.payload.prompt_cache_key, "new-generation");
  assert.equal(result.payload.metadata.session_id, "new-generation");
  assert.equal(result.payload.metadata.other, "preserve");
  assert.equal(result.payload.previous_response_id, "resp_actual");
  assert.deepEqual(body, original);
  assert.equal(headers.get("session-id"), "old");
  assert.equal(clientSessionKey(new Headers({ "session-id": "old" }), { model: "test", prompt_cache_key: "old" }),
    clientSessionKey(new Headers({ session_id: "old", "thread-id": "old" }), { model: "test", prompt_cache_key: "old" }));
  assert.equal(clientSessionKey(new Headers({ "session-id": "shared", "thread-id": "thread-a" }), { model: "test", prompt_cache_key: "cache-a" }),
    clientSessionKey(new Headers({ "session-id": "shared", "thread-id": "thread-b" }), { model: "test", prompt_cache_key: "cache-b" }));
  assert.notEqual(clientSessionKey(new Headers({ "session-id": "shared", "thread-id": "thread-a" }), { model: "test", prompt_cache_key: "cache-a" }),
    clientSessionKey(new Headers({ "session-id": "shared", "thread-id": "thread-b" }), { model: "other", prompt_cache_key: "cache-b" }));
  assert.equal(clientSessionKey(new Headers({ "thread-id": "thread-a" }), { model: "test", prompt_cache_key: "cache-a" }),
    clientSessionKey(new Headers({ "thread-id": "thread-a" }), { model: "test", prompt_cache_key: "cache-b" }));
  assert.notEqual(clientSessionKey(new Headers({ "session-id": "a" }), { model: "test" }),
    clientSessionKey(new Headers({ "session-id": "b" }), { model: "test" }));
});

test("Codex request metadata restores missing headers and stays consistent across session rotation", () => {
  const session = "01a2b1b2-b596-7923-920f-56e149b88efc";
  const turnMetadata = {
    installation_id: "installation-1", session_id: session, thread_id: session, turn_id: "turn-1",
    root_turn_id: "turn-1", window_id: `${session}:8`, window_number: 8, request_kind: "turn",
  };
  const body = {
    model: "test", input: [{ role: "user", content: "hello" }], stream: true, prompt_cache_key: session,
    client_metadata: {
      originator: "codex_cli_rs", session_id: session, thread_id: session, turn_id: "turn-1", root_turn_id: "turn-1",
      "x-codex-window-id": `${session}:8`, "x-codex-installation-id": "installation-1",
      "x-codex-turn-metadata": JSON.stringify(turnMetadata),
    },
  };
  const headers = new Headers({ accept: "text/event-stream", "content-type": "application/json",
    "session-id": session, "user-agent": "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal" });
  const complete = completeCodexRequest(headers, body);
  assert.equal(complete.get("originator"), "codex_cli_rs");
  assert.equal(complete.get("session-id"), session);
  assert.equal(complete.get("session_id"), null);
  assert.equal(complete.get("thread-id"), session);
  assert.equal(complete.get("x-client-request-id"), session);
  assert.equal(complete.get("x-codex-window-id"), `${session}:8`);
  assert.equal(complete.get("x-codex-turn-metadata"), JSON.stringify(turnMetadata));
  assert.equal(complete.get("x-codex-beta-features"), "remote_compaction_v2");
  assert.equal(complete.get("x-codex-exclude"), "tools,usage.attribution");
  assert.equal(complete.get("x-codex-exclude-stream-fields"), "delta.sequence_number,reasoning.added.encrypted_content");
  assert.equal(clientSessionKey(new Headers(), body), clientSessionKey(new Headers({ "session-id": session }), body));

  const mapped = mappedRequest(complete, body, "new-generation");
  assert.equal(mapped.headers.get("session-id"), "new-generation");
  assert.equal(mapped.headers.get("session_id"), null);
  assert.equal(mapped.headers.get("thread-id"), "new-generation");
  assert.equal(mapped.headers.get("x-codex-window-id"), "new-generation:8");
  const mappedHeaderTurn = JSON.parse(mapped.headers.get("x-codex-turn-metadata")!);
  assert.equal(mappedHeaderTurn.session_id, "new-generation");
  assert.equal(mappedHeaderTurn.thread_id, "new-generation");
  assert.equal(mappedHeaderTurn.window_id, "new-generation:8");
  assert.equal(mappedHeaderTurn.installation_id, "installation-1");
  assert.equal(mappedHeaderTurn.turn_id, "turn-1");
  assert.equal(mapped.payload.prompt_cache_key, "new-generation");
  assert.equal(mapped.payload.client_metadata.session_id, "new-generation");
  assert.equal(mapped.payload.client_metadata.thread_id, "new-generation");
  assert.equal(mapped.payload.client_metadata["x-codex-window-id"], "new-generation:8");
  const mappedBodyTurn = JSON.parse(mapped.payload.client_metadata["x-codex-turn-metadata"]);
  assert.equal(mappedBodyTurn.session_id, "new-generation");
  assert.equal(mappedBodyTurn.thread_id, "new-generation");
  assert.equal(mappedBodyTurn.window_id, "new-generation:8");
  assert.equal(mappedBodyTurn.root_turn_id, "turn-1");
  assert.equal(body.client_metadata.session_id, session);
  assert.equal(mappedRequest(new Headers({ "session-id": "old" }), undefined, "new").headers.get("session_id"), null);
});

test("Responses transport restores Codex headers from client metadata when the host omits them", async (t) => {
  const f = await fixture(t, { maxMessages: 0 });
  const session = "01a2b1b2-b596-7923-920f-56e149b88efc";
  const turnMetadata = JSON.stringify({
    installation_id: "installation-1", session_id: session, thread_id: session, turn_id: "turn-1",
    root_turn_id: "turn-1", window_id: `${session}:3`, window_number: 3, request_kind: "turn",
  });
  const response = await f.request({
    input: [{ role: "user", content: "hello" }], stream: true, prompt_cache_key: session,
    client_metadata: {
      originator: "codex_cli_rs", session_id: session, thread_id: session, turn_id: "turn-1", root_turn_id: "turn-1",
      "x-codex-window-id": `${session}:3`, "x-codex-installation-id": "installation-1",
      "x-codex-turn-metadata": turnMetadata,
    },
  }, { headers: { accept: "text/event-stream", "user-agent": "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal" } });
  assert.equal(response.status, 200);
  await response.text();
  const headers = f.calls.at(-1)!.headers;
  assert.equal(headers.originator, "codex_cli_rs");
  assert.equal(headers["session-id"], session);
  assert.equal(headers.session_id, undefined);
  assert.equal(headers["thread-id"], session);
  assert.equal(headers["x-client-request-id"], session);
  assert.equal(headers["x-codex-window-id"], `${session}:3`);
  assert.equal(headers["x-codex-turn-metadata"], turnMetadata);
  assert.equal(headers["x-codex-beta-features"], "remote_compaction_v2");
  assert.equal(headers["x-codex-exclude"], "tools,usage.attribution");
  assert.equal(headers["x-codex-exclude-stream-fields"], "delta.sequence_number,reasoning.added.encrypted_content");
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.accept, "text/event-stream");
});

test("Responses still rotates with compaction off and an exceeded message limit", async (t) => {
  const f = await fixture(t, { compactionMode: "off", maxMessages: 1, stateful: { maxRequests: 1 } });
  const opts = { headers: { "session-id": "rotation-only" } };
  const input = loopHistory();
  await f.turn({ input, store: false }, opts);
  const reply = await f.turn({ input, store: false }, opts);
  assert.doesNotMatch(JSON.stringify(reply.output), /会话 ID 已轮换。/);
  assert.notEqual(f.calls[1].sessionId, f.calls[0].sessionId);
  assert.deepEqual(f.calls[1].body.input, input);
  assert.equal(f.compactions.length + f.compactEndpoints.length + f.summaries.length, 0);
});

test("forced dialogue summary resumes the active tool turn on inference and prefix replay", async (t) => {
  const f = await fixture(t, { compactionMode: "model", messageLimitFormat: "dialogue",
    maxMessages: 9, maxRetainedRatio: 0.5, postCompactionInput: true });
  const history = [
    ...loopHistory(3), { type: "reasoning", encrypted_content: "prior-state" }, { role: "assistant", content: "Done." },
  ];
  const active = [
    { role: "user", content: "Fix the failing test and run it again." },
    { role: "assistant", phase: "commentary", content: "Checking the failure." },
    { type: "custom_tool_call", call_id: "inspect", name: "inspect", input: "test" },
    { type: "custom_tool_call_output", call_id: "inspect", output: "Assertion failed." },
  ];
  f.setSummaryText(JSON.stringify({ user: "Previous task.", assistant: "Completed." }));
  const input: JsonObject[] = [...history, ...active];
  const first = await f.turn({ input, store: false, metadata: { tool: true } });
  assert.equal(first.output[0].type, "function_call");
  assert.deepEqual(f.summaries[0].body.input.slice(1), history);
  assert.deepEqual(f.calls[0].body.input.slice(2), [...active, { role: "user", content: "继续" }]);

  await f.restart();
  const followUp = [first.output[0], { type: "function_call_output", call_id: first.output[0].call_id, output: "Passed." }];
  const reply = await f.turn({ input: [...input, ...followUp], store: false });
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.calls[1].body.input.slice(2), [...active, ...followUp]);
  assert.match(reply.output[0].content[0].text, /^reply resp_/);
});

test("SID rotation alone reuses the compressed dialogue until effective history exceeds the message limit", async (t) => {
  const f = await fixture(t, {
    compactionMode: "model", messageLimitFormat: "dialogue", sessionRotationFormat: "off",
    maxMessages: 6, stateful: { maxRequests: 1 },
  });
  f.setSummaryText(JSON.stringify({ user: "Review changes.", assistant: "Tests passed." }));
  const input = Array.from({ length: 11 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
  const send = (count: number) => f.turn({ input: input.slice(0, count), store: false }, { headers: { "session-id": "reuse-dialogue" } });

  await send(7);
  assert.notEqual(f.calls[0].sessionId, f.summaries[0].sessionId);
  assert.deepEqual(f.calls[0].body.input, [
    { role: "user", content: "Review changes." }, { role: "assistant", content: "Tests passed." }, input[6],
  ]);

  await send(9);
  assert.notEqual(f.calls[1].sessionId, f.calls[0].sessionId);
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.calls[1].body.input, [...f.calls[0].body.input, ...input.slice(7, 9)]);

  await send(11);
  assert.equal(f.summaries.length, 2);
  assert.deepEqual(JSON.parse(f.summaries[1].body.input[1].content), [...f.calls[1].body.input, input[9]]);
});

test("rotation without a message cap skips single instructions and compacts a subsequent Responses chain", async (t) => {
  const f = await fixture(t, { compactionMode: "off", maxMessages: 0, stateful: { maxRequests: 1 },
    sessionRotationFormat: "newSession", sessionRotationNotice: true });
  const opts = { headers: { "session-id": "rotate-only" } };
  await f.turn({ input: "First" }, opts);
  const second = await f.turn({ input: "Keep this instruction" }, opts);
  assert.equal(f.summaries.length, 0);
  assert.match(second.output[0].content[0].text, /会话 ID 已轮换/);
  await f.turn({ input: "Continue", previous_response_id: second.id }, opts);
  assert.equal(f.summaries.length, 1);
  assert.match(JSON.stringify(f.summaries[0].body.input), /Keep this instruction/);
  assert.doesNotMatch(JSON.stringify([f.calls, f.summaries]), /会话 ID 已轮换/);
  assert.equal(f.calls[2].body.previous_response_id, undefined);
  assert.equal(f.calls[2].body.input.at(-1).content, "Continue");
});

test("new session replaces the upstream conversation and keeps recent messages, tools and the original client ID", async (t) => {
  const f = await fixture(t, {
    maxMessages: 20, compactionMode: "pack", stateful: { maxRequests: 2 }, sessionRotationFormat: "newSession",
    compactionTargetRatio: 0.8, compactionNotice: true, sessionRotationNotice: true,
    postCompactionInput: true, postCompactionEvents: ["compaction", "sessionRotation"], contextWindowPrompt: "Window {n}",
  });
  const conversation = "conv_client";
  const history = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "turn " + i }));
  await f.turn({ conversation, input: history });
  const task = "Check the result and finish the work.";
  const second = await f.turn({ conversation, input: task, metadata: { tool: true } });
  const tool = { type: "function_call_output", call_id: second.output[0].call_id, output: "Passed." };
  const handoff = "Original objective\nCompleted checks\nNext steps";
  f.setSummaryText(handoff);
  const reply = await f.turn({ conversation, input: [tool] });
  assert.equal(reply.conversation.id, conversation);
  assert.match(reply.output[0].content[0].text, /会话 ID 已轮换。\n\n上下文已摘要到/);
  assert.equal(f.summaries.length, 1);
  const inference = f.calls[2];
  assert.notEqual(inference.body.conversation, conversation);
  assert.notEqual(inference.sessionId, f.summaries[0].sessionId);
  assert.equal(inference.history[0].content, handoff);
  assert.ok(inference.history.some(item => item.content === "turn 8"));
  assert.equal(inference.history.at(-4).content, task);
  assert.equal(inference.history.at(-3).call_id, tool.call_id);
  assert.deepEqual(inference.body.input, [tool, { role: "user", content: "继续" }]);
  assert.equal(inference.body.instructions, "Window 20");
  assert.doesNotMatch(JSON.stringify(f.summaries[0].body), /Window 20|Check the result|Passed\./);
  await f.restart();
  await f.turn({ conversation, input: "Next" });
  assert.equal(f.calls[3].body.conversation, inference.body.conversation);
  assert.equal(f.calls[3].sessionId, inference.sessionId);
  assert.doesNotMatch(JSON.stringify([f.calls, f.summaries]), /会话 ID 已轮换。|上下文已摘要到/);
});

test("an empty rotation summary keeps the full history on a clean session across restart", async (t) => {
  const f = await fixture(t, { maxMessages: 7, sessionRotationFormat: "newSession", stateful: { maxRequests: 2 } });
  const opts = { headers: { "session-id": "empty-handoff" } };
  await f.turn({ input: "First" }, opts);
  await f.turn({ input: "Second" }, opts);
  f.setSummaryText("  ");
  const input = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "message " + i }));
  const response = await f.request({ input, stream: true }, opts);
  assert.equal(streamEvents(await response.text()).at(-1).type, "response.completed");
  assert.deepEqual(f.calls[2].body.input, input);
  assert.notEqual(f.calls[2].sessionId, f.calls[1].sessionId);
  assert.notEqual(f.calls[2].sessionId, f.summaries[0].sessionId);
  await f.restart();
  await f.turn({ input }, opts);
  assert.equal(f.summaries.length, 1);
  assert.equal(f.calls[3].sessionId, f.calls[2].sessionId);
  assert.deepEqual(f.calls[3].body.input, input);
});

test("Agent handoff keeps the goal, instructions, opaque items and new tool results across restart and retries", async (t) => {
  const f = await fixture(t, { compactionMode: "off", sessionRotationFormat: "off",
    handoff: { enabled: true, mode: "agent", prepareRequests: 1, handoffRequests: 2 } });
  const opts = { headers: { "session-id": "agent-client" } };
  const body = { store: false, instructions: "Keep instructions" };
  const loop = Array.from({ length: 100 }, (_, i) => [
    { type: "function_call", name: "read", arguments: "{}", call_id: "c" + i },
    { type: "function_call_output", call_id: "c" + i, output: "x".repeat(3100) },
  ]).flat();
  const start = [{ role: "developer", content: "Read only" }, { role: "user", content: "Review files" },
    { type: "reasoning", encrypted_content: "opaque" }];
  const input = [...start, ...loop];
  assert.equal(input.length, 203);
  assert.ok(JSON.stringify(input).length > 320000);
  const stream = await f.request({ ...body, input, stream: true, metadata: { deltaOnly: true } }, opts);
  assert.match(await stream.text(), /response.completed/);
  assert.match(f.calls[0].body.instructions, /^Keep instructions[\s\S]*<HANDOFF\.md>/);
  await f.restart();
  const pending = [...input, { type: "function_call", call_id: "last", name: "verify", arguments: "{}" }];
  await f.turn({ ...body, input: pending }, opts);
  await f.turn({ ...body, input: pending }, opts);
  assert.deepEqual(f.calls.map(c => c.sessionId), ["agent-client", "agent-client", "agent-client"]);
  const completed = [...pending, { type: "function_call_output", call_id: "last", output: "all passed" }];
  const rejected = await f.request({ ...body, input: completed, metadata: { reject: true } }, opts);
  assert.equal(rejected.status, 400, await rejected.text());
  await f.restart();
  await Promise.all([f.turn({ ...body, input: completed }, opts), f.turn({ ...body, input: completed }, opts)]);
  const next = f.calls[4];
  assert.notEqual(next.sessionId, "agent-client");
  assert.equal(next.sessionId, f.calls[5].sessionId);
  assert.deepEqual(next.body.input, [...start, { role: "assistant", content: "HANDOFF.md\n检查已完成" }, ...completed.slice(-2)]);
  assert.deepEqual(f.calls[3].body.input, next.body.input);
  assert.deepEqual(f.calls[5].body.input, next.body.input);
  assert.match(next.body.instructions, /^Keep instructions[\s\S]*<HANDOFF\.md>/);
  assert.equal(f.calls[5].body.instructions, body.instructions);
  assert.equal(f.summaries.length + f.compactions.length + f.compactEndpoints.length, 0);
});

test("Agent handoff discards a note when the client edits its history and packs without another model call", async (t) => {
  const f = await fixture(t, { maxMessages: 0, handoff: { enabled: true, mode: "agent", requestThreshold: 1 } });
  const opts = { headers: { "session-id": "edited-agent" } };
  const input = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "turn " + i }));
  await f.turn({ input, metadata: { replyText: "<HANDOFF.md>old task</HANDOFF.md>" } }, opts);
  input[0].content = "New task";
  await f.turn({ input: [...input, { role: "assistant", content: "ok" }, { role: "user", content: "continue" }] }, opts);
  const outgoing = JSON.stringify(f.calls[1].body.input);
  assert.doesNotMatch(outgoing, /old task/);
  assert.match(outgoing, /original_messages_json/);
  assert.match(outgoing, /New task/);
  assert.equal(f.summaries.length, 0);
});

test("Agent preparation uses Responses input usage and preserves the previous_response_id chain after rotation", async (t) => {
  const f = await fixture(t, { maxMessages: 0, handoff: { enabled: true, mode: "agent", prepareTokens: 20, handoffTokens: 90 } });
  const first = await f.turn({ input: "goal" });
  assert.equal(f.calls[0].body.instructions, undefined);
  const second = await f.turn({ previous_response_id: first.id, input: "check", metadata: { replyText: "<HANDOFF.md>first step</HANDOFF.md>" } });
  assert.match(f.calls[1].body.instructions, /HANDOFF/);
  const third = await f.turn({ previous_response_id: second.id, input: "next step " + "x".repeat(360) });
  assert.equal(f.calls[2].body.previous_response_id, undefined);
  assert.equal(third.previous_response_id, second.id);
  assert.ok(f.calls[2].sessionId);
  assert.equal(JSON.stringify(f.calls[2].body.input).split("first step").length, 2);
  assert.deepEqual(f.calls[2].body.input[1], second.output[0]);
  assert.equal(f.summaries.length, 0);
});

test("token-only handoff uses actual input usage, then reuses its ID and packed prefix for an oversized replay", async (t) => {
  const f = await fixture(t, { maxMessages: 0, compactionMode: "off", sessionRotationFormat: "off",
    handoff: { enabled: true, tokenThreshold: 400 } });
  const opts = { headers: { "session-id": "token-only" } };
  const input = [{ role: "user", content: "x".repeat(1350) }];
  await f.turn({ input }, opts);
  input.push({ role: "assistant", content: "y".repeat(400) }, { role: "user", content: "check" });
  await f.turn({ input }, opts);
  assert.equal(f.calls[1].sessionId, "token-only");
  input.push({ role: "assistant", content: "z".repeat(3000) }, { role: "user", content: "continue" });
  f.setSummaryText("");
  await f.turn({ input }, opts);
  assert.notEqual(f.calls[2].sessionId, "token-only");
  await f.restart();
  await f.turn({ input }, opts);
  assert.equal(f.calls[3].sessionId, f.calls[2].sessionId);
  assert.deepEqual(f.calls[3].body.input, f.calls[2].body.input);
  assert.equal(f.summaries.length, 1);
});

test("token-only handoff retries a rejected inference with the cached summary on a new session", async (t) => {
  const f = await fixture(t, { maxMessages: 0, handoff: { enabled: true, tokenThreshold: 400 } });
  const opts = { headers: { "session-id": "retry-tokens" } };
  const input = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: i < 4 ? "x".repeat(550) : "next" }));
  f.setSummaryText("Earlier work confirmed.");
  const rejected = await f.request({ input, metadata: { reject: true } }, opts);
  assert.equal(rejected.status, 400, await rejected.text());
  assert.ok(JSON.stringify(f.calls[0].body.input).length < 1600);
  await f.restart();
  await f.turn({ input }, opts);
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.calls[1].body.input, f.calls[0].body.input);
  assert.notEqual(f.calls[1].sessionId, "retry-tokens");
});

test("automatic handoff rotates before the request threshold and keeps the client session", async (t) => {
  const f = await fixture(t, {
    compactionMode: "off", maxMessages: 0, stateful: { maxRequests: 10 },
    handoff: { enabled: true, requestThreshold: 2, fallback: "pack" },
    sessionRotationNotice: true,
  });
  const opts = { headers: { "session-id": "automatic-handoff" } };
  await f.turn({ input: "First" }, opts);
  await f.turn({ input: "Second" }, opts);
  const third = await f.turn({ input: "Third" }, opts);
  await f.turn({ input: "Fourth" }, opts);
  assert.equal(f.calls.length, 4);
  assert.notEqual(f.calls[2].sessionId, f.calls[1].sessionId);
  assert.equal(f.calls[3].sessionId, f.calls[2].sessionId);
  assert.equal(opts.headers["session-id"], "automatic-handoff");
  assert.match(JSON.stringify(third), /reply/);
});

test("automatic handoff waits for outstanding tool results before rotating", async (t) => {
  const f = await fixture(t, {
    compactionMode: "off", maxMessages: 0, stateful: { maxRequests: 10 },
    handoff: { enabled: true, requestThreshold: 1, fallback: "pack" },
  });
  const opts = { headers: { "session-id": "automatic-handoff-tool" } };
  const first = await f.turn({ input: "Read the file", metadata: { tool: true } }, opts);
  const call = first.output[0];
  const pending = [
    { role: "user", content: "Read the file" },
    call,
  ];
  await f.turn({ input: pending }, opts);
  assert.equal(f.calls[1].sessionId, f.calls[0].sessionId);
  const completed = [...pending, { type: "function_call_output", call_id: call.call_id, output: "File contents" }];
  await f.turn({ input: completed }, opts);
  assert.notEqual(f.calls[2].sessionId, f.calls[1].sessionId);
});

test("automatic handoff uses pack when model compaction returns empty text", async (t) => {
  const f = await fixture(t, {
    maxMessages: 4, compactionMode: "model", enablePack: false,
    handoff: { enabled: true, requestThreshold: 10, fallback: "pack" },
  });
  f.setSummaryText("  ");
  const input = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "message " + i }));
  const response = await f.request({ input, stream: true }, { headers: { "session-id": "empty-summary-pack" } });
  assert.equal(response.status, 200, await response.text());
  assert.equal(f.summaries.length, 1);
  assert.equal(f.calls.length, 1);
  assert.ok(f.calls[0].body.input.length <= 4);
});

test("a rejected handoff retries on a fresh session using the saved summary", async (t) => {
  const f = await fixture(t, { compactionMode: "off", sessionRotationFormat: "newSession", stateful: { maxRequests: 2 } });
  const opts = { headers: { "session-id": "retry-handoff" } };
  await f.turn({ input: "First" }, opts);
  await f.turn({ input: "Second" }, opts);
  const input = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "message " + i }));
  const rejected = await f.request({ input, metadata: { reject: true } }, opts);
  assert.equal(rejected.status, 400);
  await rejected.text();
  await f.restart();
  await f.turn({ input }, opts);
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.calls[3].body.input, f.calls[2].body.input);
  assert.notEqual(f.calls[3].sessionId, f.summaries[0].sessionId);
  assert.notEqual(f.calls[3].sessionId, "retry-handoff");
});

test("automatic handoff retry reuses its saved compression after restart", async (t) => {
  const f = await fixture(t, {
    compactionMode: "off", maxMessages: 0, stateful: { maxRequests: 10 },
    handoff: { enabled: true, requestThreshold: 1, fallback: "pack" },
  });
  const opts = { headers: { "session-id": "automatic-handoff-retry" } };
  await f.turn({ input: "First" }, opts);
  f.setSummaryText("Keep the completed work and continue the task.");
  const input = Array.from({ length: 7 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message ${i}` }));
  const rejected = await f.request({ input, metadata: { reject: true } }, opts);
  assert.equal(rejected.status, 400);
  await rejected.text();
  assert.equal(f.summaries.length, 1);
  const failedInput = f.calls[1].body.input;
  await f.restart();
  await f.turn({ input }, opts);
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.calls[2].body.input, failedInput);
  assert.notEqual(f.calls[2].sessionId, "automatic-handoff-retry");
});

test("simultaneous limits use the external handoff model once and keep encrypted history on the original provider", async (t) => {
  const f = await fixture(t, { maxMessages: 5, stateful: { maxRequests: 2 }, compactionMode: "responses",
    sessionRotationFormat: "newSession", summary: { provider: "summary-fixture" } });
  const opts = { headers: { "session-id": "handoff" } };
  const input = Array.from({ length: 13 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "turn " + i }));
  await f.turn({ input: input.slice(0, 7), store: false }, opts);
  assert.equal(f.compactions.length, 1);
  assert.ok(f.calls[0].body.input.some(item => item.type === "compaction"));
  await f.turn({ input, store: false }, opts);
  assert.notEqual(f.calls[1].sessionId, f.calls[0].sessionId);
  assert.equal(f.compactions.length, 1);
  assert.equal(f.summaries.length, 1);
  assert.equal(f.summaries[0].body.model, "small");
  assert.match(f.summaries[0].body.messages[0].content, /new session/);
  assert.doesNotMatch(JSON.stringify(f.summaries), /sealed-prefix|turn 12/);
  assert.deepEqual(f.calls[1].body.input, [{ role: "user", content: "Historical task summary." }, input.at(-1)]);
});

for (const format of ["line", "dialogue"] as const) {
  test(`Responses rotation alone compresses history as ${format} below the message limit`, async (t) => {
    const f = await fixture(t, { compactionMode: "model", maxMessages: 10, stateful: { maxRequests: 2 }, sessionRotationFormat: format });
    const dialogue = { user: "Review changes.", assistant: "Tests passed." };
    f.setSummaryText(format === "line" ? "Review changes.\nTests passed." : JSON.stringify(dialogue));
    const input = Array.from({ length: 5 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
    const send = () => f.turn({ input, store: false }, { headers: { "session-id": "model-rotation" } });
    await send(); await send();
    assert.equal(f.summaries.length, 0);
    await send();
    assert.equal(f.summaries.length, 1);
    assert.equal(f.compactions.length + f.compactEndpoints.length, 0);
    const summary = f.summaries[0];
    assert.notEqual(summary.sessionId, f.calls[1].sessionId);
    assert.equal(summary.sessionId, f.calls[2].sessionId);
    assert.match(summary.body.input[0].content, format === "line" ? /one line/ : /dialogue.*JSON/i);
    const prefix = format === "line" ? [{ role: "user", content: "Review changes. Tests passed." }]
      : [{ role: "user", content: dialogue.user }, { role: "assistant", content: dialogue.assistant }];
    assert.deepEqual(f.calls[2].body.input, [...prefix, input.at(-1)]);
  });
}

test("request limits rotate persistent generations; compaction calls consume the same count", async (t) => {
  const limit = 2;
  const f = await fixture(t, { maxMessages: 8, stateful: { maxRequests: limit } });
  const originalId = "codex-client-session";
  const opts = { headers: { "session-id": originalId, "thread-id": originalId,
    "x-codex-turn-state": "old-route", "x-client-request-id": "preserve-this-request-id" } };
  const input = loopHistory(), generations: string[] = [];
  for (let i = 0; i < 8; i++) {
    const reply = await f.turn({ input, prompt_cache_key: originalId, store: false }, opts);
    const call = f.calls.at(-1);
    if (!generations.length) assert.equal(call.sessionId, originalId);
    else assert.match(call.sessionId, /^[0-9a-f-]{36}$/);
    assert.equal(call.headers["x-codex-turn-state"], call.sessionId === originalId ? "old-route" : undefined);
    assert.equal(call.body.prompt_cache_key, call.sessionId);
    assert.equal(call.headers["session-id"], call.sessionId);
    assert.equal(call.headers.session_id, undefined);
    assert.equal(call.headers["thread-id"], call.sessionId);
    assert.equal(call.headers["x-client-request-id"], "preserve-this-request-id");
    generations.push(call.sessionId);
    input.push(...reply.output, { role: "user", content: `Continue step ${i}.` });
    await f.restart();
  }
  assert.ok([...f.sessionTurns.values()].every((calls) => calls <= limit));
  const total = [...f.sessionTurns.values()].reduce((sum, calls) => sum + calls, 0);
  assert.equal(new Set(generations).size, Math.ceil(total / limit));
  assert.ok(f.compactions.length > 1);
});

test("threads and cache keys inside one session share one rotation counter", async (t) => {
  const f = await fixture(t, { maxMessages: undefined, stateful: { maxRequests: 2 } });
  f.setSessionTurnLimit(2);
  const send = (thread: string, cache: string) => f.turn({ input: "Continue the implementation.", prompt_cache_key: cache, store: false },
    { headers: { "session-id": "shared-session", "thread-id": thread } });
  await send("thread-a", "cache-a");
  await send("thread-b", "cache-b");
  await send("thread-c", "cache-c");
  assert.equal(f.calls[0].sessionId, "shared-session");
  assert.equal(f.calls[1].sessionId, "shared-session");
  assert.match(f.calls[2].sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(f.calls[2].headers["thread-id"], f.calls[2].sessionId);
  assert.equal(f.calls[2].body.prompt_cache_key, f.calls[2].sessionId);
  assert.ok([...f.sessionTurns.values()].every((calls) => calls <= 2));
});

test("same-provider compaction calls consume the session rotation budget", async (t) => {
  for (const responses of [{ enabled: false }, undefined]) {
    const limit = 3;
    const f = await fixture(t, { maxMessages: 8, responses, stateful: { maxRequests: limit } });
    f.setSessionTurnLimit(limit);
    const headers = { "session-id": "limit-session", "thread-id": "limit-session" };
    const send = (input: JsonObject[] | string) => f.turn({ input, prompt_cache_key: "limit-session", store: false }, { headers });
    await send(loopHistory());
    const changed = loopHistory(); changed[0].content = "Continue the same programming task.";
    await send(changed);
    for (let i = 0; i < 3; i++) await send("Small continuation.");
    assert.ok(f.compactions.length + f.summaries.length >= 2);
    assert.ok([...f.sessionTurns.values()].every((calls) => calls <= limit));
    const ids = new Set(f.calls.map((call) => call.sessionId));
    assert.ok(ids.has("limit-session"));
    assert.ok([...ids].some((id) => /^[0-9a-f-]{36}$/.test(id)));
  }
});

test("a Codex session with multiple threads and compaction stays under the upstream session limit", async (t) => {
  const limit = 4;
  const f = await fixture(t, { maxMessages: 8, responses: { enabled: false }, stateful: { maxRequests: limit } });
  f.setSessionTurnLimit(limit);
  const threads = ["root", "child-a", "child-b"];
  const send = (index: number, input: JsonObject[] | string) => f.turn({ input, prompt_cache_key: `cache-${threads[index % 3]}`, store: false },
    { headers: { "session-id": "codex-session", "thread-id": threads[index % 3] } });
  for (let i = 0; i < 9; i++) await send(i, i % 3 === 0 ? loopHistory() : "Continue the implementation.");
  assert.ok(f.summaries.length >= 1);
  assert.ok(new Set(f.calls.map((call) => call.sessionId)).size >= 2);
  assert.ok([...f.sessionTurns.values()].every((calls) => calls <= limit));
});

test("compaction after reaching the limit starts on the rotated session", async (t) => {
  const limit = 2;
  const f = await fixture(t, { maxMessages: 8, responses: { enabled: false }, stateful: { maxRequests: limit } });
  f.setSessionTurnLimit(limit);
  const headers = { "session-id": "limit-before-compaction", "thread-id": "limit-before-compaction" };
  const send = (input: JsonObject[] | string) => f.turn({ input, prompt_cache_key: "limit-before-compaction", store: false }, { headers });
  await send("First small step.");
  await send("Second small step.");
  await send(loopHistory());
  const rotated = f.summaries.at(-1)!.sessionId;
  assert.match(rotated, /^[0-9a-f-]{36}$/);
  assert.equal(f.calls.at(-1)!.sessionId, rotated);
  assert.ok([...f.sessionTurns.values()].every((calls) => calls <= limit));
});

test("rotation appends custom input to the current delta only and preserves literal text", async (t) => {
  const content = "请检查当前进度，保留 {n}。";
  const f = await fixture(t, { maxMessages: 0, stateful: { maxRequests: 2 },
    postCompactionInput: content, postCompactionEvents: ["sessionRotation"] });
  const first = await f.turn({ input: "first" });
  const second = await f.turn({ previous_response_id: first.id, input: "second" });
  await f.restart();
  const third = await f.turn({ previous_response_id: second.id, input: "third" });
  await f.turn({ previous_response_id: third.id, input: "fourth" });
  assert.equal(f.calls[2].body.previous_response_id, second.id);
  assert.notEqual(f.calls[2].sessionId, f.calls[1].sessionId);
  assert.deepEqual(f.calls.map(({ body }) => body.input.map((item) => item.content)), [["first"], ["second"], ["third", content], ["fourth"]]);
});

test("rotation alone waits for every server-side tool result, including computer calls", async (t) => {
  const f = await fixture(t, { maxMessages: 0, stateful: { maxRequests: 1 }, postCompactionInput: true,
    postCompactionEvents: ["sessionRotation"] });
  const conversation = "conv_client";
  await f.turn({ conversation, input: "first", metadata: { tool: true } });
  f.conversations.get(conversation)!.push({ type: "computer_call", id: "cu_1", call_id: "computer_1", action: { type: "screenshot" } });
  const result = { type: "function_call_output", call_id: "active_call", output: "done" };
  await f.turn({ conversation, input: [result] });
  assert.deepEqual(f.calls[1].body.input, [result]);
  const screenshot = { type: "computer_call_output", call_id: "computer_1", output: { type: "computer_screenshot", image_url: "data:image/png;base64,AA==" } };
  await f.turn({ conversation, input: [screenshot] });
  assert.deepEqual(f.calls[2].body.input, [screenshot, { role: "user", content: "继续" }]);
});

for (const chain of ["previous_response_id", "conversation"]) test(`rotation counts upstream history against the ${chain} window`, async (t) => {
  const f = await fixture(t, { maxMessages: 3, stateful: { maxRequests: 1 }, postCompactionInput: true,
    postCompactionEvents: ["sessionRotation"] });
  const conversation = chain === "conversation" ? "conv_client" : undefined;
  const first = await f.turn({ conversation, input: "first" });
  await f.turn({ [chain]: conversation ?? first.id, input: "second" });
  assert.equal(f.calls[1].history.length, 3);
  assert.deepEqual(f.calls[1].body.input, [{ role: "user", content: "second\n\n继续" }]);
});

test("previous responses count earlier automatic input after restart and replay only the original history", async (t) => {
  const f = await fixture(t, { maxMessages: 5, stateful: { maxRequests: 1 }, postCompactionInput: true,
    postCompactionEvents: ["sessionRotation"] });
  const first = await f.turn({ input: "first" });
  const second = await f.turn({ previous_response_id: first.id, input: "second" });
  assert.equal(f.calls[1].body.input.at(-1).content, "继续");
  await f.restart();
  const third = await f.turn({ previous_response_id: second.id, input: "third" });
  assert.equal(f.calls[2].body.previous_response_id, undefined);
  assert.equal(f.calls[2].history.length, 5);
  assert.equal(f.calls[2].body.input.at(-1).content, "third\n\n继续");
  await f.turn({ previous_response_id: third.id, input: "latest" });
  assert.equal(f.compactions.length, 1);
  assert.doesNotMatch(JSON.stringify(f.compactions[0].input), /继续/);
  assert.deepEqual(f.calls[3].body.input.at(-1), { role: "user", content: "latest" });
});

test("deleting conversation items preserves identical manual text when automatic inputs shift", async (t) => {
  const f = await fixture(t, { maxMessages: 7, stateful: { maxRequests: 1 }, postCompactionInput: true,
    postCompactionEvents: ["sessionRotation"] });
  const conversation = "conv_client";
  for (const input of ["first", "second", "继续"]) await f.turn({ conversation, input });
  const items = f.conversations.get(conversation)!;
  const manual = items[5];
  for (const item of items.slice(0, 2)) await f.turn({}, { method: "DELETE", path: `/conversations/${conversation}/items/${item.id}` });
  await f.restart();
  const input = [{ role: "user", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "c" }, { role: "user", content: "latest" }];
  await f.turn({ conversation, input });
  assert.deepEqual(f.compactions[0].input.filter((item: JsonObject) => item.content === "继续"), [manual]);
  assert.deepEqual(f.calls[3].body.input, input);
});

test("custom input follows selected events once, including rotation between compaction and inference", async (t) => {
  const content = "继续验证 {n}。";
  const input = loopHistory(8);
  for (const events of [undefined, ["sessionRotation"], ["compaction", "sessionRotation"]] as const) {
    const f = await fixture(t, { maxMessages: 8, stateful: { maxRequests: 2 }, postCompactionInput: content,
      postCompactionEvents: events && [...events] });
    const send = (id: string) => f.turn({ input, store: false }, { headers: { "session-id": id } });
    await send("fresh");
    await send("fresh");
    await send("fresh");
    await f.turn({ input: "one", store: false }, { headers: { "session-id": "split" } });
    await send("split");
    assert.equal(f.compactions.length, 2);
    assert.notEqual(f.compactions[1].sessionId, f.calls[4].sessionId);
    assert.ok(!JSON.stringify(f.compactions).includes(content));
    const count = (body: JsonObject) => body.input.filter((item) => item.role === "user" && item.content === content).length;
    assert.deepEqual(f.calls.map(({ body }) => count(body)), [events?.length === 1 ? 0 : 1, events ? 1 : 0, 0, 0, 1]);
    assert.ok(f.calls.every(({ body }) => body.input.length <= 8));
  }
});

test("only standalone rotation can merge custom text into a user's current instruction", async (t) => {
  const content = "  自定义指令 {n}  ";
  const f = await fixture(t, { maxMessages: 1, responses: { enabled: false }, summary: { enabled: false }, postCompactionInput: content,
    stateful: { maxRequests: 1 }, postCompactionEvents: ["compaction", "sessionRotation"] });
  const input = [{ role: "user", content: "first" }, { role: "assistant", content: "answer" }, { role: "user", content: "latest" }];
  const headers = { "session-id": "replay" };
  await f.turn({ input }, { headers });
  await f.turn({ input }, { headers });
  assert.equal(f.calls[0].body.input.length, 1);
  assert.ok(f.calls[0].body.input[0].content.endsWith("latest"));
  assert.deepEqual(f.calls[1].body.input, f.calls[0].body.input);

  const rotate = await fixture(t, { maxMessages: 1, stateful: { maxRequests: 1 }, postCompactionInput: content,
    postCompactionEvents: ["sessionRotation"] });
  const send = (input: JsonObject[]) => rotate.turn({ input }, { headers: { "session-id": "one-message" } });
  const question = { role: "user", content: [{ type: "input_text", text: "latest" }] };
  await send([question]);
  await send([question]);
  assert.deepEqual(rotate.calls[1].body.input, [{ role: "user", content: [...question.content, { type: "input_text", text: content }] }]);
});

for (const config of [true, "继续检查"] as const) test(`replaying a conversation after restart preserves manual input identical to ${config === true ? "built-in" : "custom"} text`, async (t) => {
  const content = config === true ? "继续" : config;
  const f = await fixture(t, { maxMessages: 5, postCompactionInput: config, stateful: { maxRequests: 1 },
    postCompactionEvents: ["sessionRotation"] });
  const send = (input: string) => f.turn({ conversation: "conv_client", input });
  await send(content);
  await send("second");
  assert.equal(f.calls[1].body.input.at(-1).content, content);
  // The server expands string input into typed blocks with its own field order.
  f.conversations.get("conv_client")!.at(-2)!.content = [{ text: content, type: "input_text" }];
  await f.restart();
  await send("third");
  assert.equal(f.compactions.length, 0);
  await send("latest");
  assert.equal(f.compactions.length, 1);
  assert.equal(f.compactions[0].input.filter((item: JsonObject) => item.content === content).length, 1);
  assert.deepEqual(f.calls[3].body.input.map((item: JsonObject) => item.content), ["latest"]);
  assert.ok(f.calls.every((call) => call.history.length <= 5));
});

for (const forced of [false, true]) test(`the first inference after ${forced ? "forced" : "ordinary"} conversation compaction gets one continuation`, async (t) => {
  const f = await fixture(t, { maxMessages: 34, compactionTargetRatio: 0.2,
    postCompactionInput: true, maxRetainedRatio: forced ? 0.1 : undefined });
  const model = "nas/pirten/gpt-6.3-astra";
  const history = loopHistory(25);
  const output = history.pop()!;
  f.conversations.set("conv_client", history.map((item, i) => ({ ...item, id: `item_${i}` })));
  await f.turn({ model, conversation: "conv_client", input: [output] });
  const first = f.calls[0];
  assert.equal(first.body.input.length, forced ? 1 : 2);
  assert.deepEqual(first.body.input.at(-1), { role: "user", content: "继续" });
  if (forced) {
    assert.equal(first.history.length, 2);
    assert.equal(first.history[0].type, "compaction");
  } else {
    assert.equal(first.history.at(-2).output, output.output);
    assert.equal(first.history.at(-3).call_id, output.call_id);
  }
  assert.doesNotMatch(JSON.stringify(f.compactions), /继续/);

  const question = { role: "user", content: "请只报告当前测试结果，暂停修改。" };
  await f.turn({ model, conversation: "conv_client", input: [question] });
  assert.equal(f.compactions.length, 1);
  assert.deepEqual(f.calls[1].body.input, [question]);
});

test("long tool loops send one continuation after summary, rotation and prefix replay", async (t) => {
  const f = await fixture(t, { maxMessages: 200, compactionTargetRatio: 0.2, maxRetainedRatio: 0.8,
    postCompactionInput: true, postCompactionEvents: ["compaction", "sessionRotation"],
    responses: { enabled: false }, stateful: { maxRequests: 2 }, contextWindowPrompt: true });
  f.setSessionTurnLimit(2);
  f.setModelTurnLimit(100);
  const questions = [
    { role: "user", content: [{ type: "input_text", text: "请复现分片并发写入时的数据丢失问题。" }] },
    { role: "user", content: "请修复写入顺序，并补充并发重试测试。" },
  ];
  const first = { role: "assistant", content: "两个分片同时更新了写入位置。" };
  const input: JsonObject[] = [questions[0], first, questions[1]];
  const model = "nas/pirten/gpt-6.3-astra";
  const tools = [{ type: "function", name: "run_test", parameters: { type: "object" } }];
  const send = () => f.turn({ model, input, store: false, tools }, { headers: { "session-id": "coding-session" } });
  for (let i = 0; i < 140; i++) {
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: `验证分片 ${i} 的写入结果。` }] },
      { type: "function_call", call_id: `test_${i}`, name: "run_test", arguments: "{}" },
      { type: "function_call_output", call_id: `test_${i}`, output: "passed" });
    if (i === 69) {
      await send();
      await f.restart();
      await send();
      assert.equal(f.summaries.length, 1);
      assert.notEqual(f.calls[0].sessionId, f.calls[1].sessionId);
      assert.deepEqual(f.calls[0].body.input, f.calls[1].body.input);
    }
  }
  await send();
  assert.equal(f.summaries.length, 2);
  for (const { body } of f.summaries) {
    assert.equal(body.instructions, undefined);
    assert.equal(body.tools, undefined);
    assert.equal(body.model, model);
    assert.doesNotMatch(JSON.stringify(body.input), /继续/);
  }
  assert.deepEqual(f.calls[0].body.tools, tools);
  for (const { body } of f.calls) {
    assert.equal(body.model, model);
    assert.ok(body.input.length <= 40);
    assert.deepEqual(body.input.at(-1), { role: "user", content: "继续" });
    assert.equal(body.input.filter((item: JsonObject) => item.content === "继续").length, 1);
    assert.equal(body.input.filter((item: JsonObject) => item.role === "user").length, 2);
  }
  assert.deepEqual(f.calls.at(-1)!.body.input.slice(-3, -1), input.slice(-2));
});

test("identical histories in different client sessions or tenants receive distinct mappings", async (t) => {
  const f = await fixture(t, { maxMessages: 8, stateful: { maxRequests: 1 } });
  const input = loopHistory();
  const ids: string[] = [];
  for (const [client, key] of [["client-a", "tenant-a"], ["client-b", "tenant-a"], ["client-a", "tenant-b"]]) {
    await f.turn({ input: "prime", prompt_cache_key: client, store: false }, { key, headers: { "session-id": client } });
    await f.turn({ input, prompt_cache_key: client, store: false }, { key, headers: { "session-id": client } });
    ids.push(f.calls.at(-1).sessionId);
  }
  assert.equal(new Set(ids).size, 3);
  const calls = f.compactions.length;
  await f.restart();
  await f.turn({ input, prompt_cache_key: "client-a", store: false }, { headers: { "session-id": "client-a" } });
  assert.notEqual(f.calls.at(-1).sessionId, ids[0]);
  assert.equal(f.compactions.length, calls);
});

test("a failed compressed inference does not publish its tentative session mapping", async (t) => {
  const f = await fixture(t, { maxMessages: 8, stateful: { maxRequests: 1 } });
  const opts = { headers: { "session-id": "client-original" } };
  await f.turn({ input: "prime", prompt_cache_key: "client-original", store: false }, opts);
  const failed = await f.request({ input: loopHistory(), prompt_cache_key: "client-original", store: false, metadata: { reject: true } }, opts);
  assert.equal(failed.status, 400);
  await failed.text();
  assert.notEqual(f.calls.at(-1).sessionId, "client-original");
  await f.restart();
  await f.turn({ input: "uncompressed retry", prompt_cache_key: "client-original", store: false }, opts);
  assert.notEqual(f.calls.at(-1).sessionId, "client-original");
  assert.notEqual(f.calls.at(-1).sessionId, f.calls.at(-2).sessionId);
  assert.equal(f.calls.at(-1).body.prompt_cache_key, f.calls.at(-1).sessionId);
});

test("all stages failing on irreducible opaque history do not publish a session mapping", async (t) => {
  const f = await fixture(t, { maxMessages: 8 });
  f.failCompaction();
  f.failCompactEndpoint();
  f.failSummary();
  const input: JsonObject[] = Array.from({ length: 10 }, (_, i) => ({ type: "reasoning", encrypted_content: `opaque-${i}` }));
  input.push({ role: "user", content: "Continue." });
  const response = await f.request({ input, prompt_cache_key: "client-original", store: false }, { headers: { "session-id": "client-original", "x-codex-turn-state": "old-route" } });
  assert.equal(response.status, 422);
  const { error } = await response.json();
  assert.equal(error.code, "compaction_failed");
  assert.equal(error.attempts.at(-1).code, "no_safe_cut");
  assert.equal(f.compactions.at(-1).sessionId, "client-original");
  assert.equal(f.compactEndpoints.at(-1).sessionId, f.compactions.at(-1).sessionId);
  assert.equal(f.calls.length, 0);
  assert.equal(f.summaries.length, 1, "same-provider summary receives native encrypted history before failing");
  await f.turn({ input: "small retry", prompt_cache_key: "client-original", store: false }, { headers: { "session-id": "client-original" } });
  assert.equal(f.calls.at(-1).sessionId, "client-original");
});

test("response-chain rotation keeps the mapped session for continuation and response retrieval", async (t) => {
  const f = await fixture(t, { stateful: { maxRequests: 3 } });
  const opts = { headers: { "session-id": "original-response-session" } };
  const a = await f.turn({ input: "first" }, opts);
  const b = await f.turn({ input: "second", previous_response_id: a.id }, opts);
  const c = await f.turn({ input: "third", previous_response_id: b.id }, opts);
  const mapped = f.calls.at(-1).sessionId;
  assert.notEqual(mapped, "original-response-session");
  assert.equal(c.previous_response_id, b.id);
  await f.restart();
  const retrieved = await f.request({}, { ...opts, path: `/responses/${c.id}`, method: "GET" });
  assert.equal(retrieved.status, 200);
  assert.equal((await retrieved.json()).id, c.id);
  assert.equal(f.managementCalls.at(-1).sessionId, mapped);
  await f.turn({ input: "fourth", previous_response_id: c.id }, opts);
  assert.equal(f.calls.at(-1).sessionId, mapped);
});

test("truncated conversation recovery uses the pending generation's ID rather than the old alias", async (t) => {
  const f = await fixture(t, { stateful: { maxRequests: 3 } });
  const opts = { headers: { "session-id": "original-conversation-session" } };
  await f.turn({ conversation: "conv_client", input: "first" }, opts);
  await f.turn({ conversation: "conv_client", input: "second" }, opts);
  const response = await f.request({ conversation: "conv_client", input: "third", stream: true, metadata: { truncate: true } }, opts);
  assert.doesNotMatch(await response.text(), /response.completed/);
  const mapped = f.calls.at(-1).sessionId;
  assert.notEqual(mapped, "original-conversation-session");
  await f.restart();
  const reply = await f.turn({ conversation: "conv_client", input: "fourth" }, opts);
  assert.equal(reply.conversation.id, "conv_client");
  assert.equal(f.managementCalls.at(-1).sessionId, mapped);
  assert.equal(f.calls.at(-1).sessionId, mapped);
});


test("Responses no-control passthrough preserves raw JSON and SSE and ignores retired thresholds", async (t) => {
  const seen: { body: string; headers: Headers }[] = [];
  const rawJSON = ' { "untouched": true }\n';
  const rawSSE = 'event: custom\ndata: {"untouched":true}\n\n';
  const f = await fixture(t, { maxMessages: undefined, mode: "responses", maxTurns: 1, keepTurns: 1, stateful: { maxRequests: 0 } }, async (_url, init) => {
    seen.push({ body: init.body as string, headers: new Headers(init.headers) });
    // Include upstream latency so a prematurely aborted passthrough cannot pass.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const stream = JSON.parse(init.body as string).stream;
    return new Response(stream ? rawSSE : rawJSON, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
  });
  const body = { input: [...loopHistory(), { role: "user", content: " " }], previous_response_id: "unknown-upstream-id", prompt_cache_key: "client", store: false };
  for (const stream of [false, true]) {
    const response = await f.request({ ...body, stream }, { headers: { "session-id": "client", "x-codex-turn-state": "sticky" } });
    assert.equal(response.status, 200); assert.equal(await response.text(), stream ? rawSSE : rawJSON);
    assert.deepEqual(JSON.parse(seen.at(-1).body), { model: "test", ...body, stream, input: loopHistory() });
    assert.equal(seen.at(-1).headers.get("session-id"), "client");
    assert.equal(seen.at(-1).headers.get("x-codex-turn-state"), "sticky");
    await f.restart();
  }
});

test("Responses rotation only never compacts, accepts existing upstream response chains and survives restart", async (t) => {
  const f = await fixture(t, { compactionMode: "responses", sessionRotationFormat: "off", maxMessages: undefined, stateful: { maxRequests: 1 } });
  // An upstream response created before this transport started is valid when
  // no history-based compression has been requested.
  f.responses.set("resp_existing", { history: [{ role: "user", content: "remote context" }], reply: {} });
  const opts = { headers: { "session-id": "rotation-client" } };
  const input = loopHistory();
  let previous = "resp_existing";
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const reply = await f.turn({ input, previous_response_id: previous }, opts);
    assert.equal(f.calls.at(-1).body.previous_response_id, previous);
    assert.deepEqual(f.calls.at(-1).body.input, input);
    ids.push(f.calls.at(-1).sessionId); previous = reply.id;
    await f.restart();
  }
  assert.equal(ids[0], "rotation-client"); assert.equal(new Set(ids).size, 4);
  assert.equal(f.compactions.length, 0); assert.equal(f.compactEndpoints.length, 0); assert.equal(f.summaries.length, 0);
  const compressing = await f.secondOwner({ maxMessages: 8 }); t.after(() => compressing.close());
  const unsafe = await compressing.fetch("limited", f.upstreamURL, { method: "POST", headers: { authorization: "Bearer tenant-a" }, body: JSON.stringify({ model: "test", previous_response_id: previous, input: "continue" }) });
  assert.equal(unsafe.status, 409); assert.equal((await unsafe.json()).error.code, "unknown_response_chain");
});

test("unsetting maxRequests ignores prior mappings even when compression or prefix replay runs", async (t) => {
  const f = await fixture(t, { maxMessages: 8, stateful: { maxRequests: 1 } });
  const body = { input: loopHistory(), prompt_cache_key: "original-client", store: false };
  const headers = { authorization: "Bearer tenant-a", "session-id": "original-client", "content-type": "application/json" };
  await f.turn({ input: "prime", prompt_cache_key: "original-client", store: false }, { headers });
  await f.turn(body, { headers }); assert.notEqual(f.calls.at(-1).sessionId, "original-client");
  for (const maxMessages of [undefined, 8]) {
    const noRotation = await f.secondOwner({ maxMessages, stateful: { enabled: true, url: f.upstreamURL } });
    try {
      const response = await noRotation.fetch("limited", f.upstreamURL, { method: "POST", headers, body: JSON.stringify({ model: "test", ...body }) });
      assert.equal(response.status, 200); await response.json();
      assert.equal(f.calls.at(-1).sessionId, "original-client");
      assert.equal(f.calls.at(-1).body.prompt_cache_key, "original-client");
    } finally { await noRotation.close(); }
  }
});

test("rotation counters are shared across response branches within one stable client session", async (t) => {
  const f = await fixture(t, { maxMessages: undefined, stateful: { maxRequests: 2 } });
  const opts = { headers: { "session-id": "branched-client" } };
  const first = await f.turn({ input: "first" }, opts);
  await f.turn({ input: "branch-a", previous_response_id: first.id }, opts);
  await f.turn({ input: "branch-b", previous_response_id: first.id }, opts);
  assert.equal(f.calls[0].sessionId, "branched-client"); assert.equal(f.calls[1].sessionId, "branched-client");
  assert.notEqual(f.calls[2].sessionId, "branched-client");
});


test("recovering a truncated response advances its stable-session counter before the next rotation", async (t) => {
  const f = await fixture(t, { maxMessages: undefined, stateful: { maxRequests: 2 } });
  const opts = { headers: { "session-id": "recover-client" } };
  const first = await f.turn({ input: "first" }, opts);
  const broken = await f.request({ previous_response_id: first.id, input: "second", stream: true, metadata: { truncate: true } }, opts);
  assert.doesNotMatch(await broken.text(), /response.completed/);
  const secondId = [...f.responses.keys()].at(-1);
  await f.restart();
  await f.turn({ previous_response_id: secondId, input: "third" }, opts);
  assert.equal(f.calls[0].sessionId, "recover-client"); assert.equal(f.calls[1].sessionId, "recover-client");
  assert.notEqual(f.calls[2].sessionId, "recover-client");
});


const alphaRequest = () => ({ id: "search-request-id", input: loopHistory(20),
  commands: { search_query: [{ q: "current release", recency: 7 }], open: [{ ref_id: "https://example.com", lineno: 12 }], find: [{ ref_id: "turn0search0", pattern: "version" }] },
  settings: { external_web_access: true, filters: { allowed_domains: ["example.com"] } }, max_output_tokens: 2500,
});

test("alpha search is opt-in, POST-only and never enters inference or compression", async (t) => {
  for (const enableAlphaSearch of [undefined, false, true]) {
    const f = await fixture(t, { enableAlphaSearch });
    const body = alphaRequest(), response = await f.request(body, { path: "/alpha/search", headers: { "user-agent": "Codex TUI test", "x-codex-turn-metadata": "retain-metadata", "x-openai-actor-authorization": "gateway-only" } });
    assert.equal(response.status, enableAlphaSearch ? 200 : 404);
    const data = await response.json();
    if (enableAlphaSearch) {
      assert.equal(data.encrypted_output, "opaque-search-state"); assert.equal(data.results[0].ref_id, "turn0search0");
      assert.equal(response.headers.get("x-native-search"), "retained");
      assert.deepEqual(f.alphaSearches[0].body, { model: "test", ...body });
      assert.equal(f.alphaSearches[0].headers.authorization, "Bearer tenant-a");
      assert.equal(f.alphaSearches[0].headers["user-agent"], "Codex TUI test");
      assert.equal(f.alphaSearches[0].headers["x-codex-turn-metadata"], "retain-metadata");
      assert.equal(f.alphaSearches[0].headers["x-openai-actor-authorization"], undefined);
      const wrongMethod = await f.request(null, { path: "/alpha/search", method: "GET" });
      assert.equal(wrongMethod.status, 405); await wrongMethod.json();
    } else assert.equal(f.alphaSearches.length, 0);
    assert.equal(f.calls.length, 0); assert.equal(f.compactions.length, 0); assert.equal(f.compactEndpoints.length, 0); assert.equal(f.summaries.length, 0);
  }
});

test("alpha search preserves raw JSON, encrypted output, upstream errors and provider isolation", async (t) => {
  const seen: { url: string; body: string }[] = [], text = '{ "encrypted_output": "opaque", "output": "unchanged", "results": [] }';
  const f = await fixture(t, { maxMessages: undefined, enableAlphaSearch: true }, async (url, init) => {
    seen.push({ url: String(url), body: init.body as string });
    return new Response(seen.length === 1 ? text : '{"error":{"code":"search_refused"}}', {
      status: seen.length === 1 ? 200 : 429, headers: { "content-type": "application/json", "x-upstream": "keep" },
    });
  });
  const owner = await f.secondOwner(); t.after(() => owner.close());
  const raw = '{ "model": "test", "commands": { "open": [{"ref_id":"https://example.com"}] }, "extra": true }';
  // Use the stubbed transport so upstream JSON never gets parsed/reencoded.
  const response = await f.request(alphaRequest(), { path: "/alpha/search?trace=1" });
  assert.equal(await response.text(), text); assert.match(seen[0].url, /alpha\/search\?trace=1$/);
  const failed = await f.request(alphaRequest(), { path: "/alpha/search" });
  assert.equal(failed.status, 429); assert.equal(await failed.text(), '{"error":{"code":"search_refused"}}');
  assert.equal(failed.headers.get("x-upstream"), "keep");
  const forbidden = await f.request(alphaRequest(), { path: "/alpha/search/other" });
  assert.equal(forbidden.status, 404); await forbidden.json();
  assert.equal(seen.length, 2);
  // A real native route accepts arbitrary future fields and preserves bytes.
  const native = await owner.fetch("limited", f.upstreamURL.replace("responses", "alpha/search"), { method: "POST", headers: { authorization: "Bearer tenant-a", "content-type": "application/json" }, body: raw });
  assert.equal(native.status, 200); await native.json();
  assert.equal(f.alphaSearches[0].raw, raw);
});

test("alpha search follows committed session rotation without incrementing or resetting request counts", async (t) => {
  const f = await fixture(t, { enableAlphaSearch: true, stateful: { maxRequests: 2 } });
  const opts = { headers: { "session-id": "search-client", "thread-id": "search-client", "x-codex-turn-state": "old-state" } };
  const search = async () => {
    const response = await f.request({ ...alphaRequest(), prompt_cache_key: "search-client" }, { ...opts, path: "/alpha/search" });
    assert.equal(response.status, 200); await response.json(); return f.alphaSearches.at(-1);
  };
  assert.equal((await search()).sessionId, "search-client");
  await f.turn({ input: "one", prompt_cache_key: "search-client", store: false }, opts);
  await search(); await search();
  await f.turn({ input: "two", prompt_cache_key: "search-client", store: false }, opts);
  assert.equal(f.calls.at(-1).sessionId, "search-client");
  assert.equal((await search()).sessionId, "search-client", "Searching at the limit must not rotate by itself");
  await f.turn({ input: "three", prompt_cache_key: "search-client", store: false }, opts);
  const mapped = f.calls.at(-1).sessionId; assert.notEqual(mapped, "search-client");
  await f.restart();
  const actual = await search(); assert.equal(actual.sessionId, mapped); assert.equal(actual.body.prompt_cache_key, mapped);
  assert.equal(actual.body.id, "search-request-id"); assert.equal(actual.headers["x-codex-turn-state"], undefined);
  const isolated = await f.request({ ...alphaRequest(), prompt_cache_key: "search-client" }, { ...opts, key: "tenant-b", path: "/alpha/search" });
  assert.equal(isolated.status, 200); await isolated.json();
  assert.equal(f.alphaSearches.at(-1).sessionId, "search-client", "Another account must not reuse this tenant's session mapping");
  await f.turn({ input: "four", prompt_cache_key: "search-client", store: false }, opts);
  assert.equal(f.calls.at(-1).sessionId, mapped); assert.equal(f.compactions.length, 0);
});
