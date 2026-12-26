import test from "node:test";
import assert from "node:assert/strict";
import { parseNativeResponse } from "../lib/native.ts";

const item = { type: "compaction", id: "cmp_test", encrypted_content: "sealed-prefix" };
const completed = { id: "resp_test", status: "completed", output: [item] };
const frame = <T extends { type: string }>(event: T) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`;
const done = frame({ type: "response.output_item.done", output_index: 0, item });

test("native response accepts JSON and completed SSE without duplicating items", () => {
  assert.deepEqual(parseNativeResponse(JSON.stringify(completed)), completed);
  const text = ": keepalive\r\n\r\n" + done + frame({ type: "response.completed", response: completed }) + "data: [DONE]\r\n\r\n";
  assert.deepEqual(parseNativeResponse(text), completed);
});

test("native response recovers an item omitted from the completed output", () => {
  assert.deepEqual(parseNativeResponse(done + frame({ type: "response.completed", response: { ...completed, output: [] } })), completed);
});

test("summary text from a completed item is used once and only after the stream completes", () => {
  const message = { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "summary" }] };
  const messageDone = frame({ type: "response.output_item.done", output_index: 0, item: message });
  for (const output of [[], [message]]) {
    const terminal = frame({ type: "response.completed", response: { ...completed, output } });
    assert.deepEqual(parseNativeResponse(messageDone + terminal).output, [message]);
  }
  assert.throws(() => parseNativeResponse(messageDone));
});

test("native response rejects truncated, failed and incomplete streams", () => {
  for (const type of ["error", "response.failed", "response.incomplete", "response.cancelled"]) {
    assert.throws(() => parseNativeResponse(done + frame({ type, response: completed })));
  }
  assert.throws(() => parseNativeResponse(done + "data: [DONE]\n\n"));
  assert.throws(() => parseNativeResponse(done + frame({ type: "response.completed", response: { ...completed, status: "in_progress" } })));
  assert.throws(() => parseNativeResponse(done + "data: invalid\n\n"));
});

test("native SSE errors preserve the upstream code and reason", () => {
  assert.throws(() => parseNativeResponse(frame({ type: "error", code: "upstream_rate_limit", message: "Native compaction quota exhausted" })),
    (error: NodeJS.ErrnoException) => error.code === "upstream_rate_limit" && error.message === "Native compaction quota exhausted");
});
