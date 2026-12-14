import { randomUUID } from "node:crypto";
// Downstream-only pulses cover silent waits, including the wait for HTTP headers.
// Schedule from the last completed write so a slow reader cannot build a queue.
export async function withKeepalive(controller, signal, pulse, run) {
    if (!pulse)
        return run();
    let timer, stopped = false, pending;
    function schedule() {
        timer = setTimeout(() => progress().catch((error) => controller.abort(error)), 15000);
        timer.unref?.();
    }
    async function progress() {
        if (stopped || signal.aborted)
            return;
        if (pending)
            return pending;
        clearTimeout(timer);
        pending = pulse();
        await pending;
        pending = undefined;
        if (!stopped && !signal.aborted)
            schedule();
    }
    schedule();
    try {
        return await run(progress);
    }
    finally {
        stopped = true;
        clearTimeout(timer);
    }
}
export async function writeStreamError(protocol, prefix, output, detail) {
    const value = protocol === "responses" ? { ...detail, type: "error", param: null, sequence_number: prefix.nextSequence() }
        : protocol === "anthropic" ? { type: "error", error: { ...detail, type: "api_error" } } : { error: detail };
    const frame = (protocol === "chat" ? "" : "event: error\n") + `data: ${JSON.stringify(value)}\n\n`;
    await output.write(new TextEncoder().encode(frame));
    await output.close();
}
// A single empty item/block spans all internal progress, then prefixes inference.
// Like a compaction notice, its synthetic response ID is a durable local alias.
export function progressPrefix(protocol, body, output) {
    const id = `resp_autocompact_${randomUUID()}`, created = Math.floor(Date.now() / 1000);
    const item = { id: `msg_${randomUUID()}`, type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "", annotations: [] }] };
    const chunk = { id: id.replace("resp_", "chatcmpl_"), object: "chat.completion.chunk", created, model: body.model };
    const encoder = new TextEncoder(), decoder = new TextDecoder();
    let sequence = 0, started = false, inputUsage;
    const event = (type, value) => `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
    const responseEvent = (type, value) => event(type, { type, ...value, sequence_number: sequence++ });
    const write = (text) => output.write(encoder.encode(text));
    const reply = (value) => protocol === "responses" ? { ...value, id, output: [item, ...(value.output ?? [])] }
        : protocol === "chat" ? { ...value, id: chunk.id } : { ...value, id: item.id, content: [{ type: "text", text: "" }, ...value.content] };
    async function progress() {
        let prefix = "";
        if (!started) {
            started = true;
            if (protocol === "responses") {
                const initial = { id, object: "response", created_at: created, status: "in_progress", model: body.model, output: [], usage: null,
                    previous_response_id: body.previous_response_id ?? null,
                    conversation: body.conversation ? { id: typeof body.conversation === "string" ? body.conversation : body.conversation.id } : null };
                prefix = responseEvent("response.created", { response: initial }) + responseEvent("response.in_progress", { response: initial })
                    + responseEvent("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } })
                    + responseEvent("response.content_part.added", { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] });
            }
            else if (protocol === "anthropic")
                prefix = event("message_start", { type: "message_start", message: { id: item.id, type: "message", role: "assistant",
                        model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
                    + event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        }
        const delta = protocol === "responses" ? responseEvent("response.output_text.delta", { item_id: item.id, output_index: 0, content_index: 0, delta: "" })
            : protocol === "chat" ? event(null, { ...chunk, choices: Array.from({ length: body.n ?? 1 }, (_, index) => ({ index, delta: { role: "assistant", content: "" }, finish_reason: null })) })
                : event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "" } });
        await write(prefix + delta);
    }
    async function start() {
        if (protocol === "responses")
            await write(responseEvent("response.output_text.done", { item_id: item.id, output_index: 0, content_index: 0, text: "" })
                + responseEvent("response.content_part.done", { item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] })
                + responseEvent("response.output_item.done", { output_index: 0, item }));
        else if (protocol === "anthropic")
            await write(event("content_block_stop", { type: "content_block_stop", index: 0 }));
    }
    function writer() {
        return {
            async write(bytes) {
                let result = "";
                for (const raw of decoder.decode(bytes).split(/(?<=\n)\r?\n/)) {
                    if (!raw)
                        continue;
                    const lines = raw.split(/\r?\n/), data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
                    if (!data || data === "[DONE]") {
                        result += raw + "\n";
                        continue;
                    }
                    let value;
                    try {
                        value = JSON.parse(data);
                    }
                    catch {
                        result += raw + "\n";
                        continue;
                    }
                    if (!value || typeof value !== "object" || value.error || ["error", "response.failed", "response.cancelled"].includes(value.type)) {
                        result += raw + "\n";
                        continue;
                    }
                    if (protocol === "responses") {
                        if (["response.created", "response.in_progress"].includes(value.type))
                            continue;
                        if (typeof value.response_id === "string")
                            value.response_id = id;
                        if (typeof value.output_index === "number")
                            value.output_index++;
                        if (Array.isArray(value.response?.output))
                            value.response = reply(value.response);
                        value.sequence_number = sequence++;
                    }
                    else if (protocol === "chat")
                        value.id = chunk.id;
                    else {
                        if (value.type === "message_start") {
                            inputUsage = value.message?.usage;
                            continue;
                        }
                        if (typeof value.index === "number")
                            value.index++;
                        if (value.type === "message_delta" && inputUsage)
                            value.usage = { ...inputUsage, ...value.usage };
                    }
                    let emitted = false;
                    result += lines.flatMap((line) => {
                        if (!line.startsWith("data:"))
                            return [line];
                        if (emitted)
                            return [];
                        emitted = true;
                        return ["data: " + JSON.stringify(value)];
                    }).join("\n") + "\n";
                }
                if (result)
                    await write(result);
            },
            close: () => output.close(),
        };
    }
    return { id, output, reply, progress, start, writer, nextSequence: () => sequence++ };
}
export function prefixes(progress, notice) {
    if (!progress)
        return notice;
    if (!notice)
        return progress;
    return { id: progress.id, reply: (value) => progress.reply(notice.reply(value)),
        async start(output) { await progress.start(); await notice.start(progress.writer(output)); },
        writer: (output) => notice.writer(progress.writer(output)) };
}
