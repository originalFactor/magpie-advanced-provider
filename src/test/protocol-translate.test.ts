import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeInferenceRequest, encodeInferenceResponse, parseInferenceRequest, parseInferenceResponse,
  TranslationError, type CanonicalRequest, type CanonicalResponse,
} from "../lib/protocol-translate.ts";

test("三种协议的请求都转换为完整中间消息并改写目标模型", () => {
  const chat: CanonicalRequest = parseInferenceRequest("chat", {
    model: "public", stream: true, temperature: 0.2, max_completion_tokens: 99,
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "calling", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "result" },
    ],
    parallel_tool_calls: false, tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  });
  for (const target of ["responses", "anthropic"] as const) {
    const body = encodeInferenceRequest(chat, target, "target-model") as any;
    assert.equal(body.model, "target-model");
    assert.equal(body.stream, true);
    if (target === "responses") {
      assert.equal(body.instructions, "sys");
      assert.deepEqual(body.input.map((item: any) => item.type ?? item.role), ["user", "assistant", "function_call", "function_call_output"]);
      assert.ok(body.input.some((item: any) => item.type === "function_call_output" && item.call_id === "c1" && item.output === "result"));
      assert.equal(body.max_output_tokens, 99);
    } else {
      assert.equal(body.system, "sys");
      assert.equal(body.tool_choice.disable_parallel_tool_use, true);
      assert.ok(body.messages.some((message: any) => message.role === "assistant" && message.content.some((block: any) => block.type === "tool_use" && block.name === "lookup")));
      assert.ok(body.messages.some((message: any) => message.role === "user" && message.content.some((block: any) => block.type === "tool_result" && block.tool_use_id === "c1")));
      assert.equal(body.max_tokens, 99);
      assert.equal(body.tools[0].input_schema.type, "object");
    }
  }

  const anthropic: CanonicalRequest = parseInferenceRequest("anthropic", {
    model: "public", max_tokens: 50,
    system: [{ type: "text", text: "sys" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "lookup", input: { q: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ],
  });
  const responses = encodeInferenceRequest(anthropic, "responses", "r-model") as any;
  assert.equal(responses.model, "r-model");
  assert.ok(responses.input.some((item: any) => item.type === "function_call" && item.name === "lookup"));
  assert.ok(responses.input.some((item: any) => item.type === "function_call_output" && item.output === "ok"));
});

test("响应工具调用在协议之间双向转换", () => {
  const chat = parseInferenceResponse("chat", { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] } }], usage: { prompt_tokens: 2, completion_tokens: 3 } });
  const anthropic = encodeInferenceResponse("anthropic", chat, "public", "msg_1", 10) as any;
  assert.equal(anthropic.content[0].type, "tool_use");
  assert.equal(anthropic.content[0].input.q, 1);
  assert.equal(anthropic.stop_reason, "tool_use");

  const parsedAnthropic = parseInferenceResponse("anthropic", { content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "t1", name: "do", input: { a: 1 } }],
    stop_reason: "tool_use", usage: { input_tokens: 4, output_tokens: 5 } });
  const responses = encodeInferenceResponse("responses", parsedAnthropic, "public", "resp_1", 10) as any;
  assert.ok(responses.output.some((item: any) => item.type === "function_call" && item.name === "do" && item.call_id === "t1"));
  assert.equal(responses.usage.total_tokens, 9);
  assert.equal(responses.model, "public");
});

test("无法无损转换的字段和内容明确拒绝而不是丢弃", () => {
  const responses = parseInferenceRequest("responses", { model: "p", input: "hi", reasoning: { effort: "high" } });
  assert.equal(encodeInferenceRequest(responses, "chat", "m").reasoning_effort, "high");
  assert.doesNotThrow(() => encodeInferenceRequest(responses, "responses", "m"));
  const choices = parseInferenceRequest("chat", { model: "p", messages: [{ role: "user", content: "hi" }], n: 2 });
  assert.equal(encodeInferenceRequest(choices, "chat", "m").n, 2);
  assert.throws(() => encodeInferenceRequest(choices, "responses", "m"), TranslationError);
  assert.throws(() => parseInferenceRequest("chat", { model: "p", messages: [{ role: "user", content: [{ type: "input_audio" }] }] }), TranslationError);
  const hosted = parseInferenceRequest("responses", { model: "p", input: "hi", tools: [{ type: "web_search" }] });
  assert.deepEqual(encodeInferenceRequest(hosted, "responses", "r").tools, [{ type: "web_search" }]);
  assert.throws(() => encodeInferenceRequest(hosted, "chat", "c"), TranslationError);
  const opaque = parseInferenceResponse("responses", { status: "completed", output: [{ type: "reasoning", encrypted_content: "enc" }], usage: {} });
  assert.throws(() => encodeInferenceResponse("anthropic", opaque, "p", "id", 1), TranslationError);
  assert.doesNotThrow(() => encodeInferenceResponse("responses", opaque, "p", "id", 1));
});

import { encodeStream, streamEvents } from "../lib/protocol-translate.ts";

function sseBody(chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } });
}

async function convertStream(source: "responses" | "chat" | "anthropic", target: "responses" | "chat" | "anthropic", chunks: string[]) {
  const events = streamEvents(source, sseBody(chunks));
  const output = encodeStream(target, events, "public-model", "public-id", 10);
  return new Response(output).text();
}

test("三种协议的流式文本和工具事件可以互相转换", async () => {
  const chatChunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "hel" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const asResponses = await convertStream("chat", "responses", chatChunks);
  assert.match(asResponses, /response\.output_text\.delta/);
  assert.match(asResponses, /"delta":"hel"/);
  assert.match(asResponses, /"delta":"lo"/);
  assert.match(asResponses, /response\.completed/);

  const asAnthropic = await convertStream("chat", "anthropic", chatChunks);
  assert.match(asAnthropic, /message_start/);
  assert.match(asAnthropic, /text_delta/);
  assert.match(asAnthropic, /message_delta/);
  assert.match(asAnthropic, /message_stop/);

  const responsesChunks = [
    `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "call-1", name: "lookup" } })}\n\n`,
    `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: "{\"q\":1}" })}\n\n`,
    `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output: [{ type: "function_call", call_id: "call-1", name: "lookup", arguments: "{\"q\":1}" }], usage: { input_tokens: 3, output_tokens: 4 } } })}\n\n`,
  ];
  const asChat = await convertStream("responses", "chat", responsesChunks);
  assert.match(asChat, /"tool_calls"/);
  assert.match(asChat, /"name":"lookup"/);
  assert.match(asChat, /\[DONE\]/);

  const anthropicChunks = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 2 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "lookup" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"q\":1}" } })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const fromAnthropic = await convertStream("anthropic", "responses", anthropicChunks);
  assert.match(fromAnthropic, /response\.output_item\.added/);
  assert.match(fromAnthropic, /"name":"lookup"/);
  assert.match(fromAnthropic, /"delta":"\{\\"q\\":1\}"/);
  assert.match(fromAnthropic, /response\.completed/);
});

test("结构化输出、推理强度和用户标识经中间表示转换，兼容 Messages 版本", () => {
  const schema = { type: "object", properties: { answer: { type: "string" } } };
  const format = { type: "json_schema", json_schema: { name: "result", schema, strict: true } };
  const chat = parseInferenceRequest("chat", {
    model: "p", messages: [{ role: "user", content: "hi" }], temperature: 0.5, top_p: 0.9,
    response_format: format, reasoning_effort: "high", safety_identifier: "u", custom: "ignored",
    tools: [{ type: "function", function: { name: "lookup", parameters: schema, strict: true } }],
  });
  const responses = encodeInferenceRequest(chat, "responses", "r");
  assert.deepEqual(responses.text.format, { type: "json_schema", ...format.json_schema });
  assert.equal(responses.tools[0].strict, true);
  assert.deepEqual(encodeInferenceRequest(parseInferenceRequest("responses", responses), "chat", "c").response_format, format);
  const messages = encodeInferenceRequest(chat, "anthropic", "m");
  assert.deepEqual(messages.output_config, { effort: "high", format: { type: "json_schema", schema } });
  assert.deepEqual(messages.metadata, { user_id: "u" });
  for (const key of ["temperature", "top_p", "custom", "response_format"]) assert.equal(key in messages, false);
  const ir = parseInferenceRequest("anthropic", { ...messages, top_k: 5, temperature: 0.2 }, new Headers({ "anthropic-version": "2026-10-21" }));
  const same = encodeInferenceRequest(ir, "anthropic", "m");
  assert.equal("top_k" in same || "temperature" in same, false);
  const back = encodeInferenceRequest(ir, "chat", "c");
  assert.deepEqual(back.response_format, { type: "json_schema", json_schema: { name: "output", schema } });
  assert.equal(back.safety_identifier, "u");
});

test("Messages 缓存标记保留在原始块和工具上，跨协议转换时移除", () => {
  const cache_control = { type: "ephemeral", ttl: "1h" };
  const body = {
    model: "m", stream: false, max_tokens: 50, system: [{ type: "text", text: "sys", cache_control }],
    messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b", cache_control }] }],
    tools: [{ name: "lookup", input_schema: { type: "object" }, cache_control }],
  };
  const ir = parseInferenceRequest("anthropic", body);
  assert.deepEqual(encodeInferenceRequest(ir, "anthropic", "m"), body);
  assert.doesNotMatch(JSON.stringify(encodeInferenceRequest(ir, "responses", "m")), /cache_control/);
});

test("三协议原生往返保留消息边界、文档、音频、托管工具、压缩与嵌套扩展", () => {
  const fixtures = {
    chat: { model: "p", messages: [{ role: "developer", name: "author", content: "a" }, { role: "system", content: "b" },
      { role: "user", content: [{ type: "input_audio", input_audio: { data: "AA==", format: "wav" } }, { type: "future", vendor: true }] }],
      tools: [{ type: "custom", custom: { name: "tool", format: { type: "text" } } }] },
    responses: { model: "p", instructions: "system", input: [{ type: "compaction", encrypted_content: "opaque" },
      { type: "web_search_call", id: "ws", action: { type: "search", query: "example" } },
      { type: "future_item", extra: [1, 2] }], tools: [{ type: "web_search" }] },
    anthropic: { model: "p", max_tokens: 100, system: [{ type: "text", text: "a" }, { type: "text", text: "b" }],
      messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "summary", signature: "signed" },
        { type: "redacted_thinking", data: "opaque" }] },
      { role: "user", content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AA==" } }] }],
      tools: [{ type: "web_search_20250305", name: "web_search" }] },
  };
  for (const protocol of ["chat", "responses", "anthropic"] as const) {
    const ir = parseInferenceRequest(protocol, fixtures[protocol]);
    assert.deepEqual(encodeInferenceRequest(ir, protocol, "p"), fixtures[protocol]);
  }
});

test("文件、图片细节和多段工具结果按目标协议转换", () => {
  const request = parseInferenceRequest("responses", { model: "p", input: [
    { role: "user", content: [{ type: "input_file", file_data: "data:application/pdf;base64,AA==", filename: "a.pdf" },
      { type: "input_image", image_url: "https://images.test/x", detail: "high" }] },
    { type: "function_call", name: "lookup", call_id: "one", arguments: "{}" },
    { type: "function_call_output", call_id: "one", output: [{ type: "input_text", text: "result" }] },
  ] });
  const chat = encodeInferenceRequest(request, "chat", "c");
  assert.equal(chat.messages[0].content[1].image_url.detail, "high");
  assert.equal(chat.messages[0].content[0].file.filename, "a.pdf");
  const messages = encodeInferenceRequest(request, "anthropic", "a");
  assert.deepEqual(messages.messages[0].content[0].source, { type: "base64", media_type: "application/pdf", data: "AA==" });
  assert.deepEqual(messages.messages[2].content[0].content, [{ type: "text", text: "result" }]);
});

test("同协议响应保留原始用量与扩展，跨协议换算缓存、推理和结束原因", () => {
  const raw = { id: "r", model: "m", type: "message", role: "assistant", stop_reason: "pause_turn",
    content: [{ type: "text", text: "ok", citations: [{ type: "custom" }] }],
    usage: { input_tokens: 8, output_tokens: 2, cache_creation_input_tokens: 5, cache_read_input_tokens: 12, vendor: 1 } };
  const ir = parseInferenceResponse("anthropic", raw);
  assert.deepEqual(encodeInferenceResponse("anthropic", ir, "m", "r", 0), raw);
  const chat = encodeInferenceResponse("chat", ir, "c", "id", 0);
  assert.equal(chat.usage.prompt_tokens, 25);
  assert.equal(chat.usage.prompt_tokens_details.cached_tokens, 12);
  assert.equal(chat.choices[0].finish_reason, "stop");
  chat.usage.completion_tokens_details.reasoning_tokens = 1;
  const output = encodeInferenceResponse("responses", parseInferenceResponse("chat", chat), "p", "id", 0);
  assert.equal(output.usage.output_tokens_details.reasoning_tokens, 1);
});

test("Chat 结束原因后的 usage 帧进入 Responses 终态，推理和拒绝保持独立", async () => {
  const chunks = [
    { choices: [{ delta: { reasoning_content: "summary" } }] },
    { choices: [{ delta: { refusal: "declined" }, finish_reason: "stop" }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 2 } } },
  ].map((data) => "data: " + JSON.stringify(data) + "\n\n");
  const stream = await convertStream("chat", "responses", [...chunks, "data: [DONE]\n\n"]);
  const frames = stream.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  assert.equal(frames[0].type, "response.created");
  const terminal = frames.at(-1).response;
  assert.equal(terminal.output[0].summary[0].text, "summary");
  assert.equal(terminal.output[1].content[0].refusal, "declined");
  assert.equal(terminal.usage.output_tokens_details.reasoning_tokens, 2);
});

test("Chat 与 Responses 互转内联音频并保留编码", () => {
  const audio = { type: "input_audio", input_audio: { data: "AQID", format: "mp3" } };
  const ir = parseInferenceRequest("chat", { model: "p", messages: [{ role: "user", content: [audio] }] });
  const responses = encodeInferenceRequest(ir, "responses", "r");
  assert.equal(responses.input[0].content[0].audio_url, "data:audio/mpeg;base64,AQID");
  const back = encodeInferenceRequest(parseInferenceRequest("responses", responses), "chat", "c");
  assert.deepEqual(back.messages[0].content[0], audio);
  assert.throws(() => encodeInferenceRequest(ir, "anthropic", "a"), TranslationError);
});
