import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
const types = new Set(["message", "reasoning", "compaction", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "tool_search_call", "tool_search_output"]);
const roles = new Set(["system", "developer", "user", "assistant", "tool", "function"]);
const parts = new Set(["text", "input_text", "output_text", "input_image", "image_url", "image", "input_audio", "input_file", "file", "document", "tool_use", "tool_result", "refusal"]);
export function describeItems(items) {
    const entries = items.slice(0, 2000).map((item) => {
        const type = item.type ?? (item.role ? "message" : "unknown");
        const content = item.content;
        const blocks = Array.isArray(content) ? content : [];
        const text = typeof content === "string" ? content : blocks.filter((b) => ["text", "input_text", "output_text"].includes(b?.type)).map((b) => typeof b.text === "string" ? b.text : "").join("");
        return { type: types.has(type) ? type : "other", ...(roles.has(item.role) ? { role: item.role } : {}),
            ...(["analysis", "commentary", "final", "final_answer"].includes(item.phase) ? { phase: item.phase } : {}),
            ...(typeof content === "string" || Array.isArray(content) ? { textChars: text.length, blankText: !text.trim(),
                ...(Array.isArray(content) ? { blocks: blocks.map((b) => parts.has(b?.type) ? b.type : "other") } : {}) } : {}),
            ...(item.role === "assistant" && content == null ? { nullContent: true } : {}),
            ...(Array.isArray(item.tool_calls) ? { toolCalls: item.tool_calls.length } : {}) };
    });
    return { count: items.length, items: entries, ...(items.length > entries.length ? { omitted: items.length - entries.length } : {}) };
}
// Upstream messages and arbitrary error codes can contain credentials or prompts.
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN",
    "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "ERR_HTTP2_STREAM_ERROR", "ERR_HTTP2_SESSION_ERROR", "ConnectionClosed", "ConnectionReset"]);
export function failureDetails(caught, signal) {
    const error = caught;
    if (signal.aborted)
        return { reason: signal.reason?.name === "TimeoutError" ? "request_timeout" : "cancelled" };
    if (error?.name === "TimeoutError")
        return { reason: "attempt_timeout" };
    if (error && Number.isInteger(error.status))
        return { reason: "http_error", status: error.status };
    const code = error?.cause?.code ?? error?.code;
    return { reason: code && NETWORK_CODES.has(code) ? code : "other" };
}
// Only allowlisted codes reach clients and logs: upstream messages and error
// codes can carry credentials or prompts.
export function failureCode(caught) {
    const error = caught;
    if (error?.name === "TimeoutError")
        return "TIMEOUT";
    if (error?.name === "AbortError")
        return "CANCELLED";
    const code = error?.cause?.code ?? error?.code;
    return code && NETWORK_CODES.has(code) ? code : "UPSTREAM_CONNECTION_ERROR";
}
const HOUR_MS = 3600000;
const CLEANUP_INTERVAL_MS = 5 * 60000;
async function pruneLog(file, cutoff) {
    try {
        await stat(file);
    }
    catch (error) {
        if (error.code === "ENOENT")
            return Infinity;
        throw error;
    }
    const temp = file + ".tmp";
    let oldest = Infinity, changed = false;
    function keep(line) {
        let time = NaN;
        try {
            const value = JSON.parse(line)?.time;
            if (typeof value === "string")
                time = Date.parse(value);
        }
        catch { }
        if (!(time >= cutoff)) {
            changed = true;
            return false;
        }
        oldest = Math.min(oldest, time);
        return true;
    }
    // An interrupted sweep can leave a temporary copy. The log lock covers both paths.
    await rm(temp, { force: true });
    try {
        await pipeline(createReadStream(file, { encoding: "utf8" }), async function* (source) {
            let rest = "";
            for await (const chunk of source) {
                const lines = (rest + chunk).split("\n");
                rest = lines.pop();
                for (const line of lines)
                    if (keep(line))
                        yield line + "\n";
            }
            if (rest) {
                changed = true;
                if (keep(rest))
                    yield rest + "\n";
            }
        }, createWriteStream(temp, { flags: "wx", mode: 0o600 }));
        if (changed)
            await rename(temp, file);
        return oldest;
    }
    finally {
        await rm(temp, { force: true });
    }
}
export function createDiagnosticLog(stateDir, locks, retentionHours = 24) {
    const file = join(stateDir, "diagnostics.jsonl"), retentionMs = retentionHours * HOUR_MS;
    let nextCleanup = -Infinity, pending = Promise.resolve();
    return (event) => {
        // Serialize local writes before taking the lock shared by overlapping hosts.
        pending = pending.then(() => locks.run("diagnostics.jsonl", undefined, async () => {
            const now = Date.now();
            if (now >= nextCleanup) {
                nextCleanup = now + CLEANUP_INTERVAL_MS;
                try {
                    const oldest = await pruneLog(file, now - retentionMs);
                    nextCleanup = Math.max(nextCleanup, Math.min(now, oldest) + retentionMs);
                }
                catch (error) {
                    console.warn("magpie-autocompact: unable to prune diagnostic log", error?.code ?? "prune_error");
                }
            }
            await appendFile(file, JSON.stringify({ time: new Date(now).toISOString(), ...event }) + "\n", { mode: 0o600 });
        })).catch((error) => {
            console.warn("magpie-autocompact: unable to write diagnostic log", error?.code ?? "write_error");
        });
        return pending;
    };
}
