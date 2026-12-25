import test from "node:test";
import assert from "node:assert/strict";
import { plan, applyText, policies, counts, type HistoryProtocol, type Policy, type PolicyOptions } from "../lib/core.ts";
import { compactSession, compactHistory, CompactionError, COMPACTION_KIND } from "../lib/session-compaction.ts";
import type { JsonObject } from "../lib/types.ts";

function chat(n = 8) {
  return { model: "limited/test", stream: true, messages: [
    { role: "system", content: "Keep these instructions." },
    ...Array.from({ length: n }, (_, i) => [
      { role: "user", content: `question ${i}: ${"important context ".repeat(20)}` },
      ...(i === n - 1 ? [] : [{ role: "assistant", content: `answer ${i}` }]),
    ]).flat(),
  ] as JsonObject[], tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }], tool_choice: "auto" };
}

type RouteContext = { policy: Policy; protocol: HistoryProtocol };

function context(options: PolicyOptions = { providers: { limited: { maxMessages: 6, enablePack: true } } }, protocol: HistoryProtocol = "chat"): RouteContext {
  return { policy: policies(options)[0]?.[1], protocol };
}

function route(body: JsonObject, { policy, protocol }: RouteContext): JsonObject {
  const p = plan(body, protocol, policy);
  return p ? applyText(body, protocol, p) : body;
}

test("compaction target ratio controls retained history across protocols", () => {
  for (const protocol of ["responses", "chat", "anthropic"] as const) {
    const key = protocol === "responses" ? "input" : "messages";
    const body = { [key]: Array.from({ length: 21 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `item ${i}` })) };
    const native = protocol === "responses";
    const remaining = (ratio?: number) => {
      const p = plan(body, protocol, { maxMessages: 10, ...(ratio === undefined ? {} : { compactionTargetRatio: ratio }) }, native, native ? 1 : 0);
      assert.ok(p);
      return (native ? 1 : 0) + p.tail.length;
    };
    assert.equal(remaining(), remaining(0.5));
    assert.ok(remaining(0.25) <= 2);
    assert.ok(remaining(0.75) <= 7);
    assert.ok(remaining(0.25) < remaining(0.75));
    assert.ok(remaining(1) <= 10);
  }
});

test("native line compresses all safe history while dialogue keeps the last complete exchange", async () => {
  const input = chat(5).messages;
  const sealed = { type: "compaction", encrypted_content: "sealed" };
  for (const messageLimitFormat of ["line", "dialogue"] as const) {
    const result = await compactSession({ input }, { maxMessages: 5, compactionMode: "responses", messageLimitFormat,
      responses: { enabled: false } }, { nativePost: async () => ({ status: "completed", output: [sealed] }) });
    assert.deepEqual(result.input, [input[0], sealed, ...input.slice(messageLimitFormat === "line" ? -1 : -3)]);
  }
  await assert.rejects(compactSession({ input }, { maxMessages: 5, compactionMode: "responses" }),
    (error: CompactionError) => error.attempts.map(a => a.method).join() === "compaction_trigger,/responses/compact");
});

test("model compression picks one format and provider even when summary consumes the final call", async () => {
  const input = chat(5).messages, body = { model: "current", input };
  const dialogue = { user: "Check the change.", assistant: "Tests passed." };
  for (const useCurrentModel of [false, true]) {
    const result = await compactSession(body, {
      maxMessages: 4, compactionMode: "model", messageLimitFormat: "line", sessionRotationFormat: "dialogue",
      summary: { enabled: false, useCurrentModel, model: "other", provider: "other-provider", prompt: "保留测试结果。" },
    }, {
      willRotate: calls => calls === 1,
      summaryPost: async ({ model, messages }) => {
        assert.equal(model, useCurrentModel ? "current" : "other");
        assert.match(messages[0].content, /^保留测试结果。/);
        assert.match(messages[0].content, useCurrentModel ? /dialogue.*JSON/ : /one line/);
        return { choices: [{ finish_reason: "stop", message: { content: useCurrentModel ? JSON.stringify(dialogue) : "Tests passed." } }] };
      },
    });
    const replacement = useCurrentModel ? [{ role: "user", content: dialogue.user }, { role: "assistant", content: dialogue.assistant }]
      : [{ role: "user", content: dialogue.assistant }];
    assert.deepEqual(result.input, [input[0], ...replacement, input.at(-1)]);
  }
});

test("dialogue format rejects missing speakers without silently packing the history", async () => {
  await assert.rejects(compactHistory(chat(), "chat", { maxMessages: 5, compactionMode: "model", messageLimitFormat: "dialogue" }, {
    summaryPost: async () => ({ choices: [{ finish_reason: "stop", message: { content: '{"user":"ok","assistant":""}' } }] }),
  }), (error: CompactionError) => error.attempts.length === 1 && error.attempts[0].code === "invalid_summary");
});

test("packs old text, pins instructions, preserves current input and request controls", () => {
  const body = chat(), original = structuredClone(body), result = route(body, context());
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages[0], body.messages[0]);
  assert.ok(result.messages.at(-1).content.endsWith(body.messages.at(-1).content));
  const text = result.messages[1].content;
  assert.match(text, /question 0/); assert.match(text, /answer 5/);
  assert.deepEqual(result.tools, body.tools);
  assert.equal(result.model, body.model); assert.equal(result.stream, true); assert.equal(result.tool_choice, "auto");
  assert.deepEqual(body, original);
});

test("under limit and stateful Responses are unchanged", () => {
  assert.deepEqual(route(chat(2), context()), chat(2));
  for (const field of ["previous_response_id", "conversation"]) {
    const body = { model: "limited/test", input: [{ role: "user", content: "new question" }], [field]: "remote-id" };
    assert.deepEqual(route(body, context(undefined, "responses")), body);
  }
});

test("retired turn controls never trigger compaction without maxMessages", () => {
  const ctx = context({ providers: { limited: { maxTurns: 2, keepTurns: 2 } } });
  const body = chat(5);
  const result = route(body, ctx);
  assert.deepEqual(result, body);
  assert.equal(counts([{ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }] }], "anthropic").turns, 0);
});

test("preserves parallel tool calls and outputs together in the active turn", () => {
  const body = chat(5);
  body.messages.push({ role: "assistant", content: null, tool_calls: ["a", "b"].map((id) => ({ id, type: "function", function: { name: "read", arguments: "{}" } })) },
    { role: "tool", tool_call_id: "a", content: "A" }, { role: "tool", tool_call_id: "b", content: "B" });
  const ctx = context({ providers: { limited: { maxMessages: 7 } } });
  const result = route(body, ctx);
  assert.deepEqual(result.messages.slice(-3), body.messages.slice(-3));
  assert.ok(result.messages.length <= 7);
});

test("never cuts an outstanding call, drops a malformed tool result, or truncates an oversized active turn", () => {
  const body = chat(3);
  body.messages.splice(2, 0, { role: "assistant", tool_calls: [{ id: "open", type: "function", function: { name: "read", arguments: "{}" } }] });
  assert.deepEqual(route(body, context({ providers: { limited: { maxMessages: 3 } } })), body);
  const broken = chat(); broken.messages.splice(1, 0, { role: "tool", tool_call_id: "missing", content: "result" });
  assert.deepEqual(route(broken, context()), broken);
  const large = chat(3);
  large.messages.push(...Array.from({ length: 10 }, () => ({ role: "assistant", content: "same active turn" })));
  assert.deepEqual(route(large, context()), large);
});

test("old images, encrypted reasoning, and mid-conversation instructions are protected", () => {
  for (const content of [[{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }], [{ type: "input_audio", input_audio: { data: "AAAA" } }]]) {
    const body = chat(); body.messages[1].content = content;
    assert.deepEqual(route(body, context()), body);
  }
  const body = chat(); body.messages.splice(3, 0, { role: "developer", content: "new instructions" });
  assert.deepEqual(route(body, context()), body);
});

for (const protocol of ["anthropic", "responses", "gemini"] as const) {
  test(`compacts ${protocol} in its own wire format`, () => {
    const source = chat().messages.slice(1);
    const ctx = context(undefined, protocol);
    let body: JsonObject;
    if (protocol === "gemini") body = { model: "limited/test", contents: source.map((x) => ({ role: x.role === "assistant" ? "model" : "user", parts: [{ text: x.content }] })), systemInstruction: { parts: [{ text: "system" }] } };
    else if (protocol === "responses") body = { model: "limited/test", input: source.map((x) => ({ role: x.role, content: [{ type: x.role === "user" ? "input_text" : "output_text", text: x.content }] })), instructions: "system" };
    else body = { model: "limited/test", messages: source.map((x) => ({ role: x.role, content: [{ type: "text", text: x.content }] })), system: "system", max_tokens: 100 };
    const result = route(body, ctx), key = protocol === "gemini" ? "contents" : protocol === "responses" ? "input" : "messages";
    assert.equal(result[key].length, 3);
    assert.deepEqual(result[key].at(-1), body[key].at(-1));
    assert.deepEqual(result.systemInstruction ?? result.instructions ?? result.system, body.systemInstruction ?? body.instructions ?? body.system);
    assert.match(JSON.stringify(result[key][0]), /question 0/);
  });
}

function responsesBody() {
  return { model: "limited/test", stream: true, instructions: "original system instructions", input: [
    { role: "user", content: "first question" },
    { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "lookup" }] },
    { type: "configuration_update", reasoning: { effort: "high" } },
    { type: "configuration_update", text: { format: { type: "json_object" } } },
    { type: "reasoning", id: "rs_1", encrypted_content: "encrypted-reasoning" },
    { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "call_1", output: "found" },
    { role: "assistant", content: "done" },
    { role: "user", content: "second" }, { role: "assistant", content: "second answer" },
    { role: "user", content: "third" }, { role: "assistant", content: "third answer" },
    { role: "user", content: "current" },
  ] };
}

test("native compaction restores dynamic tools and configuration without exposing its internal request", async () => {
  const source = responsesBody(), original = structuredClone(source);
  const result = await compactSession(source, { maxMessages: 6, maxTurns: 2, keepTurns: 2, mode: "responses" }, {
    async nativePost(payload) {
      assert.equal(payload.model, source.model);
      assert.deepEqual(payload.input.at(-1), { type: "compaction_trigger" });
      assert.equal(payload.stream, true); assert.equal(payload.store, false);
      assert.equal(payload.instructions, source.instructions);
      assert.equal(payload.input.some((x) => x.content === "current"), false);
      return { status: "completed", output: [{ type: "compaction", id: "cmp_1", encrypted_content: "opaque-state" }] };
    },
  });
  assert.ok(result.input.length <= 6); assert.ok(counts(result.input, "responses").turns <= 2);
  assert.equal(result.input[0].type, "compaction");
  assert.equal(result.input[1].type, "additional_tools");
  assert.deepEqual(result.input[2], { type: "configuration_update", reasoning: { effort: "high" }, text: { format: { type: "json_object" } } });
  assert.deepEqual(result.input.at(-1), source.input.at(-1));
  assert.equal(result.instructions, source.instructions); assert.equal(result.stream, true);
  assert.deepEqual(source, original);
});

test("trailing developer instructions and configuration keep the current user turn active", async () => {
  const input = chat().messages;
  input.push({ role: "developer", content: "Keep the answer brief." }, { type: "configuration_update", reasoning: { effort: "high" } });
  const result = await compactSession({ model: "test", input }, { maxMessages: 6, maxRetainedRatio: 0.1, postCompactionInput: true }, {
    async nativePost() {
      return { status: "completed", output: [{ type: "compaction", encrypted_content: "opaque-state" }] };
    },
  });
  assert.equal(result[COMPACTION_KIND], "forced_compaction");
  assert.deepEqual(result.input.slice(-3), input.slice(-3));
});

test("invalid native compaction falls back to packing around opaque history", async () => {
  for (const output of [{ status: "incomplete", output: [{ type: "compaction", encrypted_content: "partial" }] }, { status: "completed", output: [] }]) {
    const body = responsesBody();
    const result = await compactSession(body, { maxMessages: 6 }, {
      nativePost: async () => output, compactPost: async () => ({ ...output, object: "response.compaction" }),
    });
    assert.equal(result[COMPACTION_KIND], "pack");
    assert.ok(result.input.length <= 6);
    assert.deepEqual(result.input.slice(0, 5), body.input.slice(0, 5));
    assert.match(result.input.at(-1).content, /original_messages_json/);
    assert.doesNotMatch(result.input.at(-1).content, /encrypted-reasoning/);
  }
});

test("invalid, truncated, empty or oversized summaries fall back to packing the full historical text", async () => {
  const body = { model: "test", input: chat().messages };
  for (const data of [
    { choices: [{ finish_reason: "length", message: { content: "partial" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "" } }] },
    { choices: [{ finish_reason: "stop", message: { content: "x".repeat(100000) } }] },
    { error: "unavailable" },
  ]) {
    const result = await compactSession(body, { maxMessages: 6, summary: { model: "small" } }, { summaryPost: async () => data });
    assert.match(result.input[1].content, /original_messages_json/);
    assert.match(result.input[1].content, /question 0/);
    assert.ok(result.input.at(-1).content.endsWith(body.input.at(-1).content));
  }
});

test("no feasible safe cut returns no plan", () => {
  assert.equal(plan(chat(), "chat", { maxMessages: 1 }), null);
});

function toolLoop(n = 100): { model: string; store: boolean; input: JsonObject[] } {
  return { model: "gpt-6.1-sol", store: false, input: [
    { role: "user", content: "Complete the coding task without losing the requirements." },
    ...Array.from({ length: n }, (_, i) => [
      { type: "function_call", call_id: `call_${i}`, name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: `call_${i}`, output: `result ${i}` },
    ]).flat(),
  ] };
}

test("Codex's single-user tool loop compacts below the configured message limit", async () => {
  const body = toolLoop(), original = structuredClone(body);
  let calls = 0;
  const result = await compactSession(body, { maxMessages: 80 }, {
    async nativePost(payload) {
      calls++;
      assert.equal(payload.input.at(-2).type, "function_call_output");
      assert.equal(payload.input.at(-1).type, "compaction_trigger");
      return { status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] };
    },
  });
  assert.equal(calls, 1);
  assert.ok(result.input.length <= 80);
  assert.equal(result.input[0].type, "compaction");
  assert.equal(result.input[1].type, "function_call");
  assert.deepEqual(result.input.slice(-2), body.input.slice(-2));
  assert.deepEqual(body, original);
});

for (const kind of ["forced_compaction", "forced_summary", "forced_pack"]) {
  test(`${kind} appends only the configured user message for a matching event`, async () => {
    const body = toolLoop(40);
    const policy = { maxMessages: 32, maxRetainedRatio: 0.1, postCompactionInput: true,
      responses: { enabled: kind === "forced_compaction" }, summary: { enabled: kind === "forced_summary" } };
    const callbacks = {
      nativePost: async () => ({ status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] }),
      summaryPost: async () => ({ choices: [{ finish_reason: "stop", message: { content: "Work in progress." } }] }),
    };
    const result = await compactSession(body, policy, callbacks);
    assert.equal(result[COMPACTION_KIND], kind);
    assert.equal(result.input.length, 2);
    assert.deepEqual(result.input[1], { role: "user", content: "继续" });
    const skipped = await compactSession(body, { ...policy, postCompactionEvents: ["sessionRotation"] }, callbacks);
    assert.deepEqual(skipped.input, result.input.slice(0, 1));
  });
}

test("custom input can follow a single long turn", async () => {
  const goal = { role: "user", content: "Review the project." };
  const replies = Array.from({ length: 30 }, (_, i) => ({ role: "assistant", content: `Reviewed file ${i}.` }));
  const policy = { maxMessages: 8, postCompactionInput: "继续检查。", responses: { enabled: false }, summary: { enabled: false } };
  const result = await compactSession({ input: [goal, ...replies] }, policy);
  assert.ok(result.input.length <= policy.maxMessages);
  assert.deepEqual(result.input.slice(-2), [replies.at(-1), { role: "user", content: policy.postCompactionInput }]);
  assert.match(result.input[0].content, /Review the project/);
});

test("compaction skips the extra user message while a tool call is outstanding", async () => {
  const body = toolLoop(10);
  body.input.pop();
  const result = await compactSession(body, { maxMessages: 8, postCompactionInput: "继续", responses: { enabled: false }, summary: { enabled: false } });
  assert.deepEqual(result.input.at(-1), body.input.at(-1));
});

test("a fresh instruction keeps the last slot at the retention threshold", async () => {
  const prefix = [{ role: "user", content: "one" }, { role: "assistant", content: "ack" }];
  const latest = { role: "user", content: "latest request" };
  const result = await compactSession({ input: [...prefix, latest] }, {
    maxMessages: 2, maxRetainedRatio: 1, postCompactionInput: true,
    responses: { maxInputChars: JSON.stringify(prefix).length }, summary: { enabled: false }, enablePack: false,
  }, {
    async nativePost(payload) {
      assert.deepEqual(payload.input.slice(0, -1), prefix);
      return { status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] };
    },
  });
  assert.equal(result[COMPACTION_KIND], "compaction");
  assert.deepEqual(result.input, [{ type: "compaction", encrypted_content: "sealed" }, latest]);
});

test("a full tool loop skips continuation without forcing a larger cut", async () => {
  const body = toolLoop(3);
  const result = await compactSession(body, { maxMessages: 3, maxRetainedRatio: 1, postCompactionInput: true }, {
    nativePost: async () => ({ status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] }),
  });
  assert.equal(result[COMPACTION_KIND], "compaction");
  assert.deepEqual(result.input.slice(1), body.input.slice(-2));
});

test("last fallback tool-loop pack preserves every historical item and the active tool batch", async () => {
  const body = toolLoop();
  const result = await compactSession(body, { maxMessages: 80 }, {});
  assert.ok(result.input.length <= 80);
  assert.equal(result.input[0].role, "user");
  const serialized = result.input[0].content.split("\n")[1];
  const prefix = JSON.parse(JSON.parse(serialized).historical_context);
  assert.deepEqual([...prefix, ...result.input.slice(1)], body.input);
});

for (const protocol of ["responses", "chat", "anthropic"] as const) {
  test(`${protocol}: forced pack keeps the current instruction outside historical JSON`, async () => {
    const key = protocol === "responses" ? "input" : "messages";
    const items = chat().messages;
    const body = { model: "test", [key]: items };
    const result = await compactHistory(body, protocol, { maxMessages: 6, maxRetainedRatio: 0.1, postCompactionInput: true }, {});
    assert.equal(result[COMPACTION_KIND], "forced_pack");
    const text = result[key].at(-1).content;
    assert.deepEqual(JSON.parse(JSON.parse(text.split("\n")[1]).historical_context), items.slice(1, -1));
    assert.ok(text.endsWith(items.at(-1).content));
    assert.doesNotMatch(text, /继续/);
    assert.deepEqual(result[key][0], items[0]);
  });
}

for (const [protocol, media] of [
  ["responses", [{ type: "input_image", image_url: "https://example.test/image.png" }, { type: "input_file", file_data: "data:application/pdf;base64,AAAA", filename: "test.pdf" }]],
  ["chat", [{ type: "image_url", image_url: { url: "https://example.test/image.png" } }, { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }]],
  ["anthropic", [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }, { type: "document", source: { type: "base64", media_type: "application/pdf", data: "BBBB" } }]],
] as const) for (const forced of [false, true]) {
  test(`${protocol}: ${forced ? "forced" : "safe"} pack preserves native historical media`, async () => {
    const key = protocol === "responses" ? "input" : "messages";
    const items = chat().messages;
    items[1].content = [{ type: protocol === "responses" ? "input_text" : "text", text: "Look at these files" }, ...media];
    const body = { model: "test", [key]: items }, original = structuredClone(body);
    const result = await compactHistory(body, protocol, { maxMessages: 6, ...(forced ? { maxRetainedRatio: 0.1 } : {}) }, {});
    const content = result[key][1].content;
    assert.deepEqual(content.slice(1, 3), media);
    assert.match(content[0].text, /historical_media/);
    assert.equal(result[COMPACTION_KIND], forced ? "forced_pack" : "pack");
    assert.equal(result[key].at(-1).content.at(-1).text, items.at(-1).content);
    assert.deepEqual(body, original);
  });
}

test("pack rejects media blocks unsupported by the target protocol", async () => {
  const body = chat();
  body.messages[1].content = [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }];
  await assert.rejects(compactHistory(body, "chat", { maxMessages: 6 }, {}),
    (error) => error instanceof CompactionError && error.attempts.at(-1).code === "unsupported_pack_media");
});

test("pack preserves media nested in historical tool results and its position", async () => {
  const image = { type: "input_image", image_url: "https://example.test/tool-image.png" };
  const body = toolLoop(10);
  body.input[2].output = [{ type: "input_text", text: "tool screenshot" }, image];
  const result = await compactSession(body, { maxMessages: 6 }, {});
  const content = result.input[0].content;
  assert.deepEqual(content[1], image);
  const packed = JSON.parse(JSON.parse(content[0].text.split("\n")[1]).historical_context);
  assert.equal(packed[2].output[1].historical_media, 1);
  assert.equal(packed[2].output[0].text, "tool screenshot");
});

test("forced pack retains encrypted history natively and packs adjacent tool items", async () => {
  const body = toolLoop(8);
  const sealed = { type: "compaction", encrypted_content: "sealed" };
  body.input.splice(1, 0, sealed);
  const result = await compactSession(body, { maxMessages: 6, maxRetainedRatio: 0.1 }, {});
  assert.equal(result[COMPACTION_KIND], "forced_pack");
  assert.deepEqual(result.input.slice(0, 2), body.input.slice(0, 2));
  assert.equal(result.input.length, 3);
  assert.doesNotMatch(result.input[2].content, /encrypted_content/);
});

test("partial-turn compaction preserves parallel calls, their reasoning and all outputs", async () => {
  const body = toolLoop(10);
  const active = [
    { type: "reasoning", id: "rs_active", encrypted_content: "keep-with-calls" },
    ...["a", "b"].map((id) => ({ type: "function_call", call_id: id, name: "read", arguments: "{}" })),
    ...["a", "b"].map((id) => ({ type: "function_call_output", call_id: id, output: id })),
  ];
  body.input.push(...active);
  const result = await compactSession(body, { maxMessages: 6 }, {
    async nativePost(payload) {
      assert.equal(payload.input.some((i) => i.id === "rs_active"), false);
      return { status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] };
    },
  });
  assert.deepEqual(result.input.slice(1), active);
});

test("partial-turn packing cannot split pending calls and preserves encrypted reasoning", async () => {
  const body = toolLoop(3);
  body.input.splice(1, 0, { type: "function_call", call_id: "pending", name: "read", arguments: "{}" });
  assert.equal(plan(body, "responses", { maxMessages: 4 }, true, 1), null);
  const opaque = toolLoop();
  const reasoning = { type: "reasoning", encrypted_content: "opaque" };
  opaque.input.splice(1, 0, reasoning);
  const result = await compactSession(opaque, { maxMessages: 80 }, {
    nativePost: async () => { throw new Error("unavailable"); },
  });
  assert.deepEqual(result.input[1], reasoning);
  assert.deepEqual(result.input.slice(-2), opaque.input.slice(-2));
});

test("Responses compaction tries trigger then compact, preserving the whole endpoint output", async () => {
  const body = { model: "test", instructions: "Keep the objective.", input: chat().messages };
  const order: string[] = [], preserved = { role: "user", content: "Preserved user requirements" };
  const sealed = { type: "compaction", encrypted_content: "sealed" };
  const result = await compactSession(body, { maxMessages: 6 }, {
    nativePost: async () => { order.push("trigger"); throw new Error("trigger failed"); },
    compactPost: async (payload) => {
      order.push("compact");
      assert.deepEqual(Object.keys(payload).sort(), ["input", "instructions", "model"]);
      assert.equal(payload.instructions, body.instructions);
      assert.ok(!payload.input.some((x) => x.type === "compaction_trigger"));
      return { object: "response.compaction", output: [preserved, sealed] };
    },
    summaryPost: async () => { assert.fail("Summary must not run after compact succeeds"); },
  });
  assert.deepEqual(order, ["trigger", "compact"]);
  assert.deepEqual(result.input.slice(1, 3), [preserved, sealed]);
  assert.deepEqual(result.input.at(-1), body.input.at(-1));
});

test("Responses compaction falls back to a validated summary after both native methods fail", async () => {
  const body = { model: "test", input: chat().messages }, order: string[] = [];
  const result = await compactSession(body, { maxMessages: 6 }, {
    nativePost: async () => { order.push("trigger"); return { status: "incomplete", output: [] }; },
    compactPost: async () => { order.push("compact"); return { object: "response.compaction", output: [] }; },
    summaryPost: async (payload) => {
      order.push("summary"); assert.equal(payload.model, body.model);
      return { choices: [{ finish_reason: "stop", message: { content: "Keep the goal and pending work." } }] };
    },
  });
  assert.deepEqual(order, ["trigger", "compact", "summary"]);
  assert.match(JSON.stringify(result.input), /Keep the goal and pending work/);
  assert.doesNotMatch(JSON.stringify(result.input), /original_messages_json/);
});

test("forced native compaction sends the final instruction only to inference", async () => {
  const body = { model: "test", input: chat().messages };
  const calls: string[] = [];
  const result = await compactSession(body, { maxMessages: 6, maxRetainedRatio: 0.2, postCompactionInput: "继续检查" }, {
    nativePost: async (payload) => {
      calls.push("native");
      assert.deepEqual(payload.input.slice(0, -1), body.input.slice(0, -1));
      return { status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] };
    },
  });
  assert.deepEqual(calls, ["native"]);
  assert.equal(result.input[1].type, "compaction");
  assert.equal(result[COMPACTION_KIND], "forced_compaction");
  assert.deepEqual(result.input.slice(2), body.input.slice(-1));
});

test("retained count at the threshold keeps the native result", async () => {
  const body = { model: "test", input: chat().messages };
  const nativePost = async () => ({ status: "completed", output: [{ type: "compaction", encrypted_content: "sealed" }] });
  const baseline = await compactSession(body, { maxMessages: 6 }, { nativePost });
  const result = await compactSession(body, { maxMessages: 6, maxRetainedRatio: baseline.input.length / 6 }, {
    nativePost, summaryPost: async () => { assert.fail("The threshold is strict"); },
  });
  assert.deepEqual(result, baseline);
});

test("forced summary leaves the current instruction after the historical summary", async () => {
  const body = { model: "test", input: chat().messages };
  const result = await compactSession(body, { maxMessages: 6, maxRetainedRatio: 0.2, enablePack: false, postCompactionInput: true }, {
    nativePost: async () => { throw new Error("unavailable"); },
    compactPost: async () => { throw new Error("unavailable"); },
    summaryPost: async (payload) => {
      assert.doesNotMatch(JSON.stringify(payload.messages[1]), /question 7/);
      return { choices: [{ finish_reason: "stop", message: { content: "Instructions and next step." } }] };
    },
  });
  assert.match(result.input.at(-1).content, /Instructions and next step/);
  assert.ok(result.input.at(-1).content.endsWith(body.input.at(-1).content));
  assert.doesNotMatch(result.input.at(-1).content, /继续/);
});

test("forced same-provider summary consumes encrypted history as native input", async () => {
  const body = { model: "test", input: chat().messages };
  body.input.splice(2, 0, { type: "compaction", encrypted_content: "sealed-history" });
  const result = await compactSession(body, { maxMessages: 6, maxRetainedRatio: 0.2, enablePack: false }, {
    summaryPost: async (payload) => {
      assert.equal(payload.native, true);
      assert.deepEqual(payload.messages.slice(1, -1), body.input.slice(1, -1));
      return { choices: [{ finish_reason: "stop", message: { content: "Keep the requirements." } }] };
    },
  });
  assert.equal(result[COMPACTION_KIND], "forced_summary");
  assert.match(result.input.at(-1).content, /Keep the requirements/);
  assert.doesNotMatch(JSON.stringify(result.input), /sealed-history/);
});

test("Responses compaction reports all failed stages, including incomplete or invalid summaries", async () => {
  const body = { model: "test", input: chat().messages };
  for (const summary of [undefined, "", "x".repeat(100000), "truncated"]) {
    await assert.rejects(compactSession(body, { maxMessages: 6, enablePack: false }, {
      nativePost: async () => { throw Object.assign(new Error("trigger rate limited"), { code: "rate_limit_error", status: 429 }); },
      compactPost: async () => { throw Object.assign(new Error("compact route missing"), { status: 404 }); },
      summaryPost: async () => ({ choices: [{ finish_reason: summary === "truncated" ? "length" : "stop", message: { content: summary } }] }),
    }), (error) => {
      assert.ok(error instanceof CompactionError);
      assert.deepEqual(error.attempts.map((a) => a.method), ["compaction_trigger", "/responses/compact", "summary"]);
      assert.equal(error.attempts[0].status, 429); assert.equal(error.attempts[1].status, 404);
      assert.equal(error.attempts[2].code, "invalid_summary"); return true;
    });
  }
});

test("an oversized standalone compact result continues to summary instead of bypassing limits", async () => {
  const body = { model: "test", input: chat().messages };
  const result = await compactSession(body, { maxMessages: 6 }, {
    nativePost: async () => { throw new Error("unavailable"); },
    compactPost: async () => ({ object: "response.compaction", output: [...body.input, { type: "compaction", encrypted_content: "sealed" }] }),
    summaryPost: async () => ({ choices: [{ finish_reason: "stop", message: { content: "A short valid summary." } }] }),
  });
  assert.ok(result.input.length <= 6);
  assert.match(JSON.stringify(result.input), /A short valid summary/);
});

test("successful HTTP responses containing upstream errors remain explicit failures", async () => {
  await assert.rejects(compactSession({ model: "test", input: chat().messages }, { maxMessages: 6, enablePack: false }, {
    nativePost: async () => ({ error: { code: "trigger_rejected", message: "Trigger is disabled" } }),
    compactPost: async () => ({ error: { code: "compact_rejected", message: "Compact is disabled" } }),
    summaryPost: async () => ({ error: { code: "summary_rejected", message: "Summary is disabled" } }),
  }), (error: CompactionError) => {
    assert.deepEqual(error.attempts.map((a) => a.code), ["trigger_rejected", "compact_rejected", "summary_rejected"]);
    assert.deepEqual(error.attempts.map((a) => a.message), ["Trigger is disabled", "Compact is disabled", "Summary is disabled"]);
    return true;
  });
});


test("native web search history and encrypted search state stay native during compaction", async () => {
  const search = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "release" } };
  const state = { type: "web_search_output", encrypted_output: "opaque-search-state" };
  const body = toolLoop(); body.input.splice(1, 0, search, state);
  const policy = { maxMessages: 8, enableAlphaSearch: true };
  const compacted = await compactSession(body, policy, { nativePost: async (payload) => {
    assert.ok(payload.input.some((item) => item.encrypted_output === state.encrypted_output));
    assert.ok(payload.input.some((item) => item.id === search.id));
    return { status: "completed", output: [{ type: "compaction", encrypted_content: "sealed-search-context" }] };
  } });
  assert.equal(compacted.input[0].encrypted_content, "sealed-search-context");
  const packed = await compactSession(body, policy);
  assert.deepEqual(packed.input.slice(0, 3), body.input.slice(0, 3));
  assert.ok(packed.input.length <= 8);
  assert.doesNotMatch(packed.input[3].content, /opaque-search-state|web_search_call/);
});

for (const protocol of ["responses", "chat", "anthropic"] as const) for (const forced of [false, true]) {
  test(`${protocol}: ${forced ? "forced" : "safe"} pack never merges across adjacent opaque items`, async () => {
    const key = protocol === "responses" ? "input" : "messages";
    const barrier = (n: number) => protocol === "responses" ? { type: "compaction", id: `cmp_${n}`, encrypted_content: `sealed-${n}` }
      : protocol === "chat" ? { role: "assistant", content: `answer ${n}`, encrypted_content: `sealed-${n}` }
        : { role: "assistant", content: [{ type: "thinking", thinking: `thought ${n}`, signature: `sealed-${n}` },
          { type: "redacted_thinking", data: `sealed-data-${n}` }, { type: "text", text: `answer ${n}` }] };
    const items = chat().messages;
    items.splice(4, 0, barrier(1), barrier(2));
    const body = { model: "test", [key]: items }, original = structuredClone(body);
    const result = await compactHistory(body, protocol, { maxMessages: 6, ...(forced ? { maxRetainedRatio: 0.1 } : {}) });
    assert.ok(result[key].length <= 6);
    assert.deepEqual(result[key].slice(2, 4), items.slice(4, 6));
    const before = result[key][1].content;
    assert.deepEqual(JSON.parse(JSON.parse(before.split("\n")[1]).historical_context), items.slice(1, 4));
    assert.doesNotMatch(before + result[key].at(-1).content, /sealed-/);
    assert.match(result[key].at(-1).content, /question 7/);
    assert.deepEqual(body, original);
  });
}

for (const protocol of ["responses", "chat", "anthropic"] as const) {
  test(`${protocol}: pack retains an entire tool batch that crosses an opaque boundary`, async () => {
    const key = protocol === "responses" ? "input" : "messages";
    const batch = protocol === "responses" ? [
      { type: "function_call", call_id: "crossing", name: "read", arguments: "{}" },
      { type: "reasoning", encrypted_content: "sealed" },
      { type: "function_call_output", call_id: "crossing", output: "result" },
    ] : protocol === "chat" ? [
      { role: "assistant", content: null, tool_calls: [{ id: "crossing", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "assistant", content: null, encrypted_content: "sealed" },
      { role: "tool", tool_call_id: "crossing", content: "result" },
    ] : [
      { role: "assistant", content: [{ type: "tool_use", id: "crossing", name: "read", input: {} }] },
      { role: "assistant", content: [{ type: "redacted_thinking", data: "sealed" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "crossing", content: "result" }] },
    ];
    const items = chat().messages;
    items.splice(3, 0, ...batch);
    const result = await compactHistory({ [key]: items }, protocol, { maxMessages: 8 });
    assert.deepEqual(result[key].slice(2, 5), batch);
    assert.doesNotMatch(result[key][1].content + result[key].at(-1).content, /crossing|sealed/);
  });
}

test("forced pack appends continuation after a final encrypted item without altering it", async () => {
  const body = toolLoop(4);
  const final = { type: "compaction", encrypted_content: "final-sealed-state" };
  body.input.push(final);
  const result = await compactSession(body, { maxMessages: 4, maxRetainedRatio: 0.1, postCompactionInput: "继续" });
  assert.deepEqual(result.input.at(-2), final);
  assert.deepEqual(result.input.at(-1), { role: "user", content: "继续" });
  assert.doesNotMatch(result.input[0].content, /final-sealed-state/);
});

test("pack fails explicitly when preserved encrypted items alone exceed the limit", async () => {
  const body = { input: [...Array.from({ length: 5 }, (_, i) => ({ type: "compaction", encrypted_content: `sealed-${i}` })),
    { role: "user", content: "Continue." }] };
  for (const forced of [false, true]) {
    await assert.rejects(compactSession(body, { maxMessages: 3, ...(forced ? { maxRetainedRatio: 0.1 } : {}) }),
      (error) => error instanceof CompactionError && error.attempts.at(-1).code === "no_safe_cut");
  }
});
