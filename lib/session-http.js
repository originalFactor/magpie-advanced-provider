import { HTTPError } from "./session-request.js";
import { failureCode } from "./diagnostics.js";
const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding", "accept-encoding", "upgrade", "proxy-authorization", "proxy-authenticate", "trailer", "te"]);
const TERMINAL = new Set(["response.completed", "response.incomplete", "response.failed", "response.cancelled"]);
const CONTEXT_WINDOW_PROMPT = "当前对话的自动压缩窗口为 {n} 条消息（工具调用和结果也计数）。超过窗口后，历史消息会被自动压缩。请节约上下文，减少工具调用轮次，尽量批量调用工具。";
export function headersFrom(source) {
    return new Headers([...new Headers(source)].filter(([key]) => !HOP.has(key.toLowerCase())));
}
export function jsonReply(upstream, value) {
    const headers = headersFrom(upstream.headers);
    headers.set("content-type", "application/json");
    return new Response(JSON.stringify(value), { status: upstream.status, headers });
}
export const BODY_LIMIT = 16 * 1024 * 1024;
export async function readText(body, limit = BODY_LIMIT) {
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
        size += chunk.length;
        if (size > limit)
            throw new HTTPError(413, "body_too_large", "Response body exceeds the configured limit");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}
export async function readJSON(body) {
    const text = await readText(body);
    try {
        return JSON.parse(text);
    }
    catch {
        throw new HTTPError(502, "invalid_json", "Invalid JSON response");
    }
}
export function upstreamError(status, detail) {
    return new HTTPError(status, typeof detail?.code === "string" ? detail.code : typeof detail?.type === "string" ? detail.type : "upstream_http_error", typeof detail?.message === "string" ? detail.message : `Upstream returned HTTP ${status}`);
}
export async function requireUpstreamSuccess(response) {
    if (response.ok)
        return response;
    let detail;
    try {
        detail = (await readJSON(response.body))?.error;
    }
    catch { }
    throw upstreamError(response.status, detail);
}
export function errorBody(error, req, policy, summaryCredential, upstreams) {
    const values = [req.headers.get("authorization"), req.headers.get("api-key"), req.headers.get("x-api-key"),
        policy?.stateful?.apiKeyEnv && process.env[policy.stateful.apiKeyEnv], summaryCredential].filter((value) => !!value);
    for (const value of [...values])
        if (/^Bearer\s+/i.test(value))
            values.push(value.replace(/^Bearer\s+/i, ""));
    const clean = (text) => [...upstreams.values()].reduce((result, upstream) => upstream.redact(result), values.reduce((result, value) => result.split(value).join("[REDACTED]"), String(text)))
        .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]").replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]").slice(0, 1500);
    if (error instanceof HTTPError)
        return { type: "magpie_autocompact_error", code: clean(error.code), message: clean(error.message), status: error.status };
    const failures = error?.attempts;
    if (!failures) {
        const code = failureCode(error);
        return { type: "magpie_autocompact_error", code: "session_transport_error", message: `Session request could not be completed safely (${code})`, reason: code };
    }
    const attempts = failures.map((attempt) => ({ ...attempt, code: clean(attempt.code), message: clean(attempt.message) }));
    return { type: "magpie_autocompact_error", code: "compaction_failed",
        message: "All configured compaction methods failed: " + attempts.map((a) => `${a.method}${a.status ? ` (HTTP ${a.status})` : ""}: ${a.message}`).join("; "), attempts };
}
export function inputItems(input) {
    if (input === undefined || input === null)
        return [];
    if (typeof input === "string")
        return [{ role: "user", content: input }];
    if (!Array.isArray(input) || input.some((x) => !x || typeof x !== "object" || Array.isArray(x)))
        throw new HTTPError(400, "invalid_input", "input must be a string or an array of items");
    return input;
}
export function emptyMessage(item) {
    if (typeof item.role !== "string" || (item.type !== undefined && item.type !== "message"))
        return false;
    if (typeof item.content === "string")
        return !item.content.trim();
    if (!Array.isArray(item.content))
        return false;
    return item.content.every((part) => part && typeof part === "object"
        && ["text", "input_text", "output_text"].includes(part.type) && typeof part.text === "string" && !part.text.trim());
}
export function nonEmptyMessages(items) {
    return items.filter((item) => !emptyMessage(item));
}
export function withContextWindowPrompt(body, protocol, policy) {
    const configured = policy.contextWindowPrompt;
    if (!policy.maxMessages || configured === undefined || configured === false)
        return body;
    const prompt = (configured === true ? CONTEXT_WINDOW_PROMPT : configured).replaceAll("{n}", String(policy.maxMessages));
    const append = (content) => Array.isArray(content) ? [...content, { type: "text", text: prompt }]
        : content ? `${content}\n\n${prompt}` : prompt;
    if (protocol !== "chat") {
        const key = protocol === "responses" ? "instructions" : "system";
        return { ...body, [key]: append(body[key]) };
    }
    const messages = body.messages.slice();
    const index = messages.findIndex((message) => message.role === "system");
    if (index < 0)
        messages.unshift({ role: "system", content: prompt });
    else
        messages[index] = { ...messages[index], content: append(messages[index].content) };
    return { ...body, messages };
}
export function clientReply(reply, original) {
    const result = { ...reply };
    if (original.previous_response_id)
        result.previous_response_id = original.previous_response_id;
    if (original.conversation) {
        const id = typeof original.conversation === "string" ? original.conversation : original.conversation.id;
        result.conversation = typeof result.conversation === "string" ? id : { ...(result.conversation ?? {}), id };
    }
    return result;
}
// Fetch-native streaming: publishing headers does not release the session
// transaction. It lasts until the stream finishes or the reader cancels it.
export function outputStream(upstream, deliver, controller, signal) {
    const channel = new TransformStream(), reader = channel.readable.getReader();
    let finished = false, onAbort;
    const cleanup = () => { finished = true; signal.removeEventListener("abort", onAbort); };
    const body = new ReadableStream({
        start(sink) {
            onAbort = () => {
                if (finished)
                    return;
                cleanup();
                sink.error(signal.reason);
                void reader.cancel(signal.reason).catch(() => { });
            };
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted)
                onAbort();
        },
        async pull(sink) {
            try {
                const part = await reader.read();
                if (finished)
                    return;
                if (part.done) {
                    cleanup();
                    sink.close();
                }
                else
                    sink.enqueue(part.value);
            }
            catch (error) {
                if (!finished) {
                    cleanup();
                    sink.error(error);
                }
            }
        },
        cancel(reason) { cleanup(); controller.abort(reason); return reader.cancel(reason); },
    });
    deliver(new Response(body, { status: upstream.status, headers: headersFrom(upstream.headers) }));
    return channel.writable.getWriter();
}
export async function copyBody(upstream, output) {
    if (upstream.body)
        for await (const chunk of upstream.body)
            await output.write(chunk);
    await output.close();
}
export async function relaySSE(upstream, output, original, commit, observe) {
    const encoder = new TextEncoder();
    const write = (text) => output.write(encoder.encode(text));
    const decoder = new TextDecoder();
    let buffer = "", terminal = false;
    async function frame(raw) {
        const parts = raw.split(/\r?\n/);
        const lines = parts.filter((x) => x.startsWith("data:")).map((x) => x.slice(5).replace(/^ /, ""));
        if (!lines.length || lines.join("\n") === "[DONE]") {
            await write(raw);
            return;
        }
        let event;
        try {
            event = JSON.parse(lines.join("\n"));
        }
        catch {
            await write(raw);
            return;
        }
        if (event?.response && typeof event.response === "object") {
            if (!terminal && typeof event.response.id === "string")
                await observe(event.response);
            if (TERMINAL.has(event.type)) {
                await commit(event.response);
                terminal = true;
            }
            if (!original.previous_response_id && !original.conversation) {
                await write(raw);
                return;
            }
            event.response = clientReply(event.response, original);
            // Retain event/id/retry/comment fields and their order. JSON data may
            // span several SSE lines; replace only that data payload.
            let emitted = false;
            const rewritten = parts.flatMap((line) => {
                if (!line.startsWith("data:"))
                    return [line];
                if (emitted)
                    return [];
                emitted = true;
                return ["data: " + JSON.stringify(event)];
            }).join(raw.includes("\r\n") ? "\r\n" : "\n");
            await write(rewritten);
        }
        else
            await write(raw);
    }
    for await (const chunk of upstream.body) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > 16 * 1024 * 1024)
            throw new Error("SSE event too large");
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const end = boundary.index + boundary[0].length;
            await frame(buffer.slice(0, end));
            buffer = buffer.slice(end);
        }
    }
    buffer += decoder.decode();
    if (buffer)
        await frame(buffer);
    await output.close();
}
export async function relayMessageSSE(response, output, protocol, commit, choices = 1) {
    const decoder = new TextDecoder(), encoder = new TextEncoder(), finished = new Set();
    let buffer = "", terminal = false, stopReason;
    async function frame(raw) {
        const data = raw.split(/\r?\n/).filter((s) => s.startsWith("data:")).map((s) => s.slice(5).trimStart()).join("\n");
        if (data && data !== "[DONE]") {
            let event;
            try {
                event = JSON.parse(data);
            }
            catch {
                await output.write(encoder.encode(raw));
                return;
            }
            if (!event || typeof event !== "object" || event.error || event.type === "error") {
                await output.write(encoder.encode(raw));
                return;
            }
            if (protocol === "chat" && Array.isArray(event.choices))
                for (const choice of event.choices) {
                    if (typeof choice?.finish_reason === "string" && choice.finish_reason)
                        finished.add(choice.index);
                }
            if (protocol === "anthropic") {
                if (event.type === "message_delta")
                    stopReason = event.delta?.stop_reason ?? stopReason;
                if (event.type === "message_stop" && stopReason && !terminal) {
                    await commit();
                    terminal = true;
                }
            }
        }
        if (protocol === "chat" && data === "[DONE]" && finished.size >= choices && !terminal) {
            await commit();
            terminal = true;
        }
        await output.write(encoder.encode(raw));
    }
    for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        if (buffer.length > 16 * 1024 * 1024)
            throw new Error("SSE event too large");
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            const end = boundary.index + boundary[0].length;
            await frame(buffer.slice(0, end));
            buffer = buffer.slice(end);
        }
    }
    buffer += decoder.decode();
    if (buffer)
        await frame(buffer);
    await output.close();
}
