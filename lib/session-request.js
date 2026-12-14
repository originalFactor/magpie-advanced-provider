export class HTTPError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
// Each upstream stage starts a fresh idle window. Downstream writes never renew it.
export function idleTimeout(signals, timeoutMs) {
    const controller = new AbortController(), signal = AbortSignal.any([...signals, controller.signal]);
    let timer;
    const close = () => { clearTimeout(timer); signal.removeEventListener("abort", close); };
    const progress = () => {
        clearTimeout(timer);
        if (timeoutMs && !signal.aborted) {
            timer = setTimeout(() => controller.abort(new DOMException("Upstream response timed out", "TimeoutError")), timeoutMs);
            timer.unref?.();
        }
    };
    signal.addEventListener("abort", close, { once: true });
    progress();
    return { signal, progress, close };
}
export function abortable(promise, signal) {
    if (signal.aborted) {
        void promise.catch(() => { });
        return Promise.reject(signal.reason);
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
}
export async function fetchProgress(fetchImpl, url, init, requestTimeout, timeoutMs = 0, onProgress) {
    const deadline = idleTimeout([init.signal], timeoutMs);
    let response;
    try {
        deadline.signal.throwIfAborted();
        response = await abortable(Promise.resolve(fetchImpl(url, { ...init, signal: deadline.signal })).then((value) => {
            if (deadline.signal.aborted) {
                void value.body?.cancel().catch(() => { });
                deadline.signal.throwIfAborted();
            }
            return value;
        }), deadline.signal);
    }
    catch (error) {
        deadline.close();
        throw error;
    }
    if (!response.body) {
        deadline.close();
        return response;
    }
    // Reading a rejection body must not by itself commit HTTP 200 to the client.
    if (!response.ok)
        onProgress = undefined;
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let ended = false, onAbort, eventStream, tail = "";
    const close = () => {
        ended = true;
        deadline.close();
        deadline.signal.removeEventListener("abort", onAbort);
    };
    const progress = async () => {
        requestTimeout.progress();
        deadline.progress();
        if (onProgress)
            await abortable(Promise.resolve(onProgress()), deadline.signal);
    };
    const body = new ReadableStream({
        start(sink) {
            onAbort = () => {
                if (ended)
                    return;
                close();
                sink.error(deadline.signal.reason);
                void reader.cancel(deadline.signal.reason).catch(() => { });
            };
            deadline.signal.addEventListener("abort", onAbort, { once: true });
            if (deadline.signal.aborted)
                onAbort();
        },
        async pull(sink) {
            try {
                const part = await reader.read();
                if (ended)
                    return;
                if (part.done) {
                    close();
                    sink.close();
                    return;
                }
                if (part.value.byteLength) {
                    const text = decoder.decode(part.value, { stream: true });
                    // Native compaction can return SSE even with a JSON Content-Type.
                    if (eventStream === undefined && text.trimStart())
                        eventStream = response.headers.get("content-type")?.includes("text/event-stream")
                            || /^(?:[deir:]|\uFEFF)/.test(text.trimStart());
                    if (eventStream) {
                        const pending = tail + text;
                        const boundaries = pending.match(/\r?\n\r?\n/g);
                        if (boundaries) {
                            requestTimeout.progress();
                            deadline.progress();
                            for (let i = 0; i < boundaries.length; i++)
                                if (onProgress)
                                    await abortable(Promise.resolve(onProgress()), deadline.signal);
                            const last = /(?:[\s\S]*\r?\n\r?\n)([\s\S]*)$/.exec(pending);
                            tail = (last?.[1] ?? "").slice(-3);
                        }
                        else
                            tail = pending.slice(-3);
                    }
                    else
                        await progress();
                }
                if (!ended)
                    sink.enqueue(part.value);
            }
            catch (error) {
                if (!ended) {
                    close();
                    sink.error(error);
                    void reader.cancel(error).catch(() => { });
                }
            }
        },
        cancel(reason) { close(); return reader.cancel(reason); },
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
