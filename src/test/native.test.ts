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

test("summary recovers ordered text deltas only at a successful terminal event and prefers final content", () => {
  const partial = frame({ type: "response.output_text.delta", output_index: 1, content_index: 1, delta: "B" })
    + frame({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "A" })
    + frame({ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "1" })
    + frame({ type: "response.output_text.done", output_index: 1, content_index: 1, text: "B2" });
  const end = (output: unknown[]) => frame({ type: "response.completed", response: { ...completed, output } });
  assert.throws(() => parseNativeResponse(partial));
  assert.deepEqual(parseNativeResponse(partial + end([])).output[0].content,
    [{ type: "output_text", text: "A1" }, { type: "output_text", text: "B2" }]);
  const message = { type: "message", role: "assistant", content: [{ type: "output_text", text: "final" }] };
  assert.deepEqual(parseNativeResponse(partial + end([message])).output, [message]);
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
