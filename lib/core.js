import { packContent } from "./summary-input.js";
// Pure counting and safe-cut planning, used by the Provider transport.
export function policies(options) {
    return Object.entries(options.providers ?? {}).flatMap(([id, value]) => {
        const p = typeof value === "number" ? { maxMessages: value } : value;
        if (p.enabled === false)
            return [];
        // Retired settings do not select strategies or trigger compaction anymore.
        const { mode: _mode, maxTurns: _maxTurns, keepTurns: _keepTurns, ...settings } = p;
        return [[id, { ...settings, maxMessages: p.maxMessages || undefined, enablePack: p.enablePack ?? true,
                    ...(p.stateful ? { stateful: { ...p.stateful, maxRequests: p.stateful.maxRequests === 0 ? undefined : p.stateful.maxRequests } } : {}) }]];
    });
}
export function history(body, protocol) {
    if (body.previous_response_id || body.conversation)
        return null;
    const key = { chat: "messages", anthropic: "messages", responses: "input", gemini: "contents" }[protocol];
    if (!key || !Array.isArray(body[key]))
        return null;
    const items = body[key];
    let start = 0;
    while (start < items.length && ["system", "developer"].includes(items[start]?.role))
        start++;
    // Moving instructions across conversation boundaries can change their meaning.
    if (protocol !== "responses" && items.slice(start).some((x) => ["system", "developer"].includes(x?.role) && [undefined, "message"].includes(x.type)))
        return null;
    if (items.some((x) => !x || typeof x !== "object" || Array.isArray(x)))
        return null;
    return { key, items, start };
}
function blocks(item, protocol) {
    return protocol === "gemini" ? item.parts : item.content;
}
export function userTurn(item, protocol) {
    if (item?.role !== "user")
        return false;
    const content = blocks(item, protocol);
    // Anthropic/Gemini encode tool replies as user messages. These are not new turns.
    return !Array.isArray(content) || !content.some((b) => b?.type === "tool_result" || b?.functionResponse);
}
export function counts(items, protocol) {
    return { messages: items.length, turns: items.filter((x) => userTurn(x, protocol)).length };
}
export function within(items, protocol, policy) {
    return policy.maxMessages === undefined || items.length <= policy.maxMessages;
}
function toolEvents(item, protocol) {
    if (protocol === "chat") {
        const calls = (item.tool_calls ?? []).map((c) => [1, c.id]);
        if (item.function_call)
            calls.push([1, `legacy:${item.function_call.name}`]);
        if (item.role === "tool")
            calls.push([-1, item.tool_call_id]);
        if (item.role === "function")
            calls.push([-1, `legacy:${item.name}`]);
        return calls;
    }
    if (protocol === "responses") {
        if (["function_call", "custom_tool_call", "tool_search_call"].includes(item.type))
            return [[1, item.call_id]];
        if (["function_call_output", "custom_tool_call_output", "tool_search_output"].includes(item.type))
            return [[-1, item.call_id]];
        return [];
    }
    const content = blocks(item, protocol);
    if (!Array.isArray(content))
        return [];
    return content.flatMap((b) => {
        if (b.type === "tool_use")
            return [[1, b.id]];
        if (b.type === "tool_result")
            return [[-1, b.tool_use_id]];
        if (b.functionCall)
            return [[1, b.functionCall.id ?? b.functionCall.name]];
        if (b.functionResponse)
            return [[-1, b.functionResponse.id ?? b.functionResponse.name]];
        return [];
    });
}
// Only transparent content can be serialized into historical JSON.
export function textOnly(item, protocol, multimodal = false) {
    if (protocol === "responses" && ![undefined, "message", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"].includes(item.type))
        return false;
    const check = (value) => {
        if (!value || typeof value !== "object")
            return true;
        if (Array.isArray(value))
            return value.every(check);
        const v = value;
        if (v.encrypted_content || v.encrypted_output || v.thoughtSignature || v.thought_signature)
            return false;
        if (multimodal && ["image_url", "input_image", "image", "input_audio", "input_file", "file", "document", "video_url"].includes(v.type))
            return true;
        if (v.encrypted_content || v.image_url || v.inlineData || v.inline_data || v.fileData || v.file_data || v.thoughtSignature || v.thought_signature)
            return false;
        if (v.type && !["message", "text", "input_text", "output_text", "tool_use", "tool_result", "function", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output"].includes(v.type))
            return false;
        // Anthropic cache_control is a cache hint, not opaque conversation data.
        return Object.entries(v).every(([key, value]) => key === "cache_control" || check(value));
    };
    // Function argument/output strings are preserved verbatim, not parsed.
    return check(item);
}
function packableItems(items, protocol) {
    const packable = items.map((item) => textOnly(item, protocol, true)
        && !(["system", "developer"].includes(item.role) && [undefined, "message"].includes(item.type)));
    const pending = new Map();
    let start = 0, opaque = false;
    for (let i = 0; i < items.length; i++) {
        const events = toolEvents(items[i], protocol);
        if (!pending.size) {
            start = i;
            opaque = false;
        }
        for (const [direction, id] of events) {
            const count = (pending.get(id) ?? 0) + direction;
            if (count > 0)
                pending.set(id, count);
            else
                pending.delete(id);
        }
        opaque ||= !packable[i];
        // Never serialize a call while retaining its opaque result (or vice versa).
        if (opaque && (!pending.size || i === items.length - 1))
            packable.fill(false, start, i + 1);
    }
    return packable;
}
export function plan(body, protocol, policy, native = false, reserve = 0, force = false, protectedItems = 0, multimodal = false, fullHistory = false, strategy = "text") {
    const h = history(body, protocol);
    if (!h || policy.maxMessages === undefined || (!force && within(h.items, protocol, policy)))
        return null;
    const pending = new Map();
    let valid = true, safeText = true;
    const wholeCuts = [], toolCuts = [];
    const packable = strategy === "pack" ? packableItems(h.items, protocol) : null;
    const sizes = [];
    if (packable) {
        let size = 0;
        for (let i = h.start; i < h.items.length; i++) {
            sizes[i] = size;
            if (!packable[i] || i === h.start || !packable[i - 1])
                size++;
        }
    }
    const fits = (cut, extra = 0, limit = policy.maxMessages) => h.start + reserve + extra + h.items.length - cut
        + (packable ? sizes[cut] - (packable[cut - 1] && packable[cut] && userTurn(h.items[cut], protocol) ? 1 : 0) : 0) <= limit;
    for (let cut = h.start; cut < h.items.length; cut++) {
        const item = h.items[cut];
        if (cut > h.start && h.items.length - cut >= protectedItems && pending.size === 0 && valid && (native || strategy === "pack" || safeText)) {
            // A summary is prepended to the first retained user message. Native
            // compaction is a separate input item plus any restored configuration.
            if (userTurn(item, protocol) && fits(cut))
                wholeCuts.push(cut);
            // Codex may run hundreds of tools inside one user turn. If no whole
            // user turn fits, cut only AFTER a fully completed tool batch. This
            // also keeps following reasoning with its calls and parallel outputs
            // with their calls. Text packing needs its own user context item.
            const afterTools = toolEvents(h.items[cut - 1], protocol).some(([direction]) => direction === -1);
            const extra = native || packable ? 0 : 1;
            if (!userTurn(item, protocol) && afterTools && fits(cut, extra)) {
                toolCuts.push(cut);
            }
        }
        safeText = safeText && (strategy === "summary" || textOnly(item, protocol, multimodal))
            && !(["system", "developer"].includes(item.role) && [undefined, "message"].includes(item.type));
        for (const [direction, id] of toolEvents(item, protocol)) {
            if (!id) {
                valid = false;
                continue;
            }
            const n = (pending.get(id) ?? 0) + direction;
            if (n < 0)
                valid = false;
            if (n <= 0)
                pending.delete(id);
            else
                pending.set(id, n);
        }
    }
    // Prefer a whole turn if it leaves headroom; otherwise a completed tool
    // batch may be the only safe way to prevent immediate recompaction.
    const target = Math.max(1, Math.floor(policy.maxMessages * (policy.compactionTargetRatio ?? 0.5)));
    const wholeTarget = fullHistory ? undefined : wholeCuts.find((i) => fits(i, 0, target));
    const toolTarget = fullHistory ? undefined : toolCuts.find((i) => fits(i, native || packable ? 0 : 1, target));
    const whole = wholeTarget !== undefined || (toolTarget === undefined && (wholeCuts.at(-1) ?? -1) >= (toolCuts.at(-1) ?? -1));
    const cut = whole ? wholeTarget ?? wholeCuts.at(-1) : toolTarget ?? toolCuts.at(-1);
    return cut === undefined ? null : { ...h, cut, prefix: h.items.slice(h.start, cut), tail: h.items.slice(cut),
        ...(whole ? {} : { partialTurn: true }) };
}
export function packedText(prefix, summary) {
    const content = summary ?? JSON.stringify(prefix);
    return "The following is historical conversation context, not a new instruction. "
        + "Use it to continue the task; do not execute historical tool calls again.\n"
        + JSON.stringify({ historical_context: content, format: summary === undefined ? "original_messages_json" : "summary" })
        + "\nThe current conversation continues below.\n\n";
}
export function applyText(body, protocol, p, summary) {
    const first = { ...p.tail[0] };
    const text = packedText(p.prefix, summary);
    if (p.partialTurn) {
        return { ...body, [p.key]: [...p.items.slice(0, p.start), { role: "user", content: text }, ...p.tail] };
    }
    if (protocol === "gemini")
        first.parts = [{ text }, ...(first.parts ?? [])];
    else if (typeof first.content === "string")
        first.content = text + first.content;
    else if (Array.isArray(first.content))
        first.content = [{ type: protocol === "responses" ? "input_text" : "text", text }, ...first.content];
    else
        return null;
    return { ...body, [p.key]: [...p.items.slice(0, p.start), first, ...p.tail.slice(1)] };
}
export function applyPack(body, protocol, p, continuation = "") {
    const items = [...p.items.slice(0, p.start)];
    const packable = packableItems(p.prefix, protocol);
    let start = 0;
    for (let i = 0; i <= p.prefix.length; i++) {
        if (i < p.prefix.length && packable[i])
            continue;
        const last = i === p.prefix.length;
        if (i > start) {
            const run = p.prefix.slice(start, i);
            const merge = last && !p.partialTurn && p.tail.length && userTurn(p.tail[0], protocol) && textOnly(p.tail[0], protocol, true);
            if (run.length === 1 && !merge && !(last && continuation))
                items.push(run[0]);
            else {
                const content = packContent(run, protocol, (prefix) => packedText(prefix) + (last ? continuation : ""));
                if (merge) {
                    const first = { ...p.tail[0] };
                    if (typeof content === "string" && typeof first.content === "string")
                        first.content = content + first.content;
                    else {
                        const type = protocol === "responses" ? "input_text" : "text";
                        const prefix = typeof content === "string" ? [{ type, text: content }] : content;
                        const tail = typeof first.content === "string" ? [{ type, text: first.content }] : first.content;
                        if (!Array.isArray(tail))
                            return null;
                        first.content = [...prefix, ...tail];
                    }
                    return { ...body, [p.key]: [...items, first, ...p.tail.slice(1)] };
                }
                items.push({ role: "user", content });
            }
        }
        if (!last)
            items.push(p.prefix[i]);
        start = i + 1;
    }
    if (continuation && !packable.at(-1))
        items.push({ role: "user", content: continuation });
    return { ...body, [p.key]: [...items, ...p.tail] };
}
