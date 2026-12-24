import assert from "node:assert/strict";
import test from "node:test";
import { createSseParser } from "../lib/sse.ts";
import type { StreamOutput } from "../lib/session-http.ts";
import { progressPrefix } from "../lib/session-stream-prefix.ts";

test("SSE 解析器按字节增量处理跨块 UTF-8、CRLF 与末尾帧", () => {
  const raw = 'event: delta\r\ndata: {"text":"你好"}\r\n\r\n: keepalive\r\n\r\ndata: tail';
  const parser = createSseParser();
  const frames = [];
  for (const byte of new TextEncoder().encode(raw)) frames.push(...parser.push(Uint8Array.of(byte)));
  frames.push(...parser.flush());
  assert.deepEqual(frames.map((frame) => frame.block), [
    'event: delta\r\ndata: {"text":"你好"}',
    ": keepalive",
    "data: tail",
  ]);
  assert.deepEqual(frames.map((frame) => frame.boundary), ["\r\n\r\n", "\r\n\r\n", ""]);
  assert.equal(frames.map((frame) => frame.raw).join(""), raw);
});

test("SSE 解析器拒绝超过上限的单个事件", () => {
  const parser = createSseParser(16);
  assert.throws(() => parser.push(new TextEncoder().encode("data: 0123456789abcdef\n\n")), /SSE event too large/);
});

test("进度前缀 writer 跨块改写流事件并无损解码 UTF-8", async () => {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  let closed = false;
  const output: StreamOutput = {
    async write(bytes) { chunks.push(Uint8Array.from(bytes)); },
    async close() { closed = true; },
  };
  const prefix = progressPrefix("responses", { model: "public-model" }, output);
  await prefix.progress();
  chunks.length = 0;

  const writer = prefix.writer();
  const complete = encoder.encode('event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","response_id":"resp_upstream","output_index":0,"delta":"你好"}\r\n\r\n');
  const split = complete.indexOf(0xe4) + 1;
  await writer.write(complete.slice(0, split));
  await writer.write(complete.slice(split));
  await writer.write(encoder.encode('data: {"type":"response.output_text.delta","response_id":"resp_upstream","output_index":0,"delta":"末尾"}'));
  await writer.close();

  const text = new TextDecoder().decode(Buffer.concat(chunks));
  assert.equal(closed, true);
  assert.doesNotMatch(text, /\uFFFD/);
  const events = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
  assert.deepEqual(events.map((event) => event.delta), ["你好", "末尾"]);
  for (const event of events) {
    assert.equal(event.response_id, prefix.id);
    assert.equal(event.output_index, 1);
    assert.equal(typeof event.sequence_number, "number");
  }
  assert.equal(events[1].sequence_number, events[0].sequence_number + 1);
});
