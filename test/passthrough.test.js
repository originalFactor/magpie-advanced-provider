import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionTransport } from "../lib/session-transport.js";
import { compactionNotice } from "../lib/compaction-notice.js";
const frame = (value) => `id: upstream-event\r\ndata: ${JSON.stringify(value)}\r\n\r\n`;
for (const protocol of ["responses", "chat", "anthropic"]) {
    test(`${protocol}: inference passes upstream errors, partial replies and unknown payloads unchanged`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "magpie-passthrough-test-"));
        const endpoint = { responses: "responses", chat: "chat/completions", anthropic: "messages" }[protocol];
        const url = `https://upstream.example/v1/${endpoint}`;
        let payload, contentType, status;
        const transport = await createSessionTransport({ providers: { probe: {
                    protocol, http1Only: true, maxMessages: 80, stateful: { enabled: true, url },
                } } }, { stateDir: root, fetchImpl: async (_url, init) => {
                assert.equal(init.protocol, "http1.1");
                const bytes = new TextEncoder().encode(payload);
                return new Response(new ReadableStream({ start(sink) {
                        sink.enqueue(bytes.subarray(0, 17));
                        sink.enqueue(bytes.subarray(17));
                        sink.close();
                    } }), { status, headers: { "content-type": contentType, "x-upstream": "preserved" } });
            } });
        t.after(async () => { await transport.close(); await rm(root, { recursive: true, force: true }); });
        const error = { code: "upstream_failure", message: "Original upstream failure" };
        const failed = { id: "resp_partial", status: "failed", output: [], error };
        const cases = [
            ["application/json", ` { "error": ${JSON.stringify(error)} }\n`],
            ["application/json", "{\"upstream\":\"partial\"}"],
            ["text/plain", "not a JSON response\n"],
            ["application/json", JSON.stringify({ error }), 400],
            ["application/json", JSON.stringify({ error }), 502],
            ["text/event-stream", frame({ type: "response.failed", response: failed })],
            ["text/event-stream", frame({ choices: {} }) + frame({ choices: [null] })],
            ["text/event-stream", frame({ type: "error", error })],
            ["text/event-stream", "data: not-json\r\n\r\ndata: null\r\n\r\n"],
            ["text/event-stream", frame({ type: "unknown.event", payload: "原样保留" })],
            ["text/event-stream", frame({ type: "response.output_text.delta", delta: "partial" })],
            ["text/event-stream", "data: {\"partial\":true}"],
            ...["id", "status", "output"].flatMap((missing) => {
                const reply = { ...failed };
                delete reply[missing];
                return [["application/json", JSON.stringify(reply)], ["text/event-stream", frame({ type: "response.failed", response: reply })]];
            }),
        ];
        for (const [type, text, code = 200] of cases) {
            contentType = type;
            payload = text;
            status = code;
            const response = await transport.fetch("probe", url, { method: "POST",
                headers: { authorization: "Bearer test-key", "content-type": "application/json" },
                body: JSON.stringify({ model: "test", stream: type === "text/event-stream", store: false,
                    ...(protocol === "responses" ? { input: [{ role: "user", content: "probe" }] } : { messages: [{ role: "user", content: "probe" }] }) }),
            });
            assert.equal(response.status, code);
            assert.equal(response.headers.get("x-upstream"), "preserved");
            assert.equal(response.headers.get("content-type"), type);
            assert.equal(await response.text(), text, `${type}: ${text}`);
        }
    });
}
for (const protocol of ["responses", "chat", "anthropic"]) {
    test(`${protocol}: compaction notices preserve upstream failure and unparseable frames`, async () => {
        const notice = compactionNotice(protocol, { model: "test" }, "pack", 1);
        const actual = [];
        const writer = notice.writer({ write: async (bytes) => { actual.push(Buffer.from(bytes).toString("utf8")); }, close: async () => { } });
        const frames = [frame({ type: "error", error: { message: "upstream failure" } }),
            frame({ type: "response.failed", response: { error: { message: "missing terminal fields" } } }),
            "data: not-json\r\n\r\n", "data: null\r\n\r\n"];
        for (const raw of frames)
            await writer.write(new TextEncoder().encode(raw));
        await writer.close();
        assert.deepEqual(actual, frames);
    });
}
