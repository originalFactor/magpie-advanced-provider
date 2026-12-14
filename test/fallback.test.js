import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { Provider02 } from "../autocompact.provider.js";
import { providerBaseURLs, providerCredentials, providerSettings } from "../lib/provider-config.js";
import { createUpstreamFallback } from "../lib/upstream-fallback.js";
import { createSessionTransport } from "../lib/session-transport.js";
const config = { baseURL: ["https://a.example/v1", "https://b.example/api"], key: { id: "pool", name: "Test pool", keys: ["key-one", "key-two"] }, models: { test: {} } };
const client = { client: { auth: { set: async () => { } } } };
const pair = (url, init) => `${new URL(url).host[0]}:${init.headers.get("authorization")?.replace("Bearer ", "") ?? init.headers.get("x-api-key")}`;
test("list configuration validates every entry, normalizes duplicates and preserves scalar compatibility", async () => {
    assert.deepEqual(providerBaseURLs({ baseURL: ["https://a.example/v1/", " https://a.example/v1 "] }), ["https://a.example/v1/"]);
    assert.deepEqual(providerCredentials({ apiKey: { id: "pool", keys: [" key-one ", "key-one", "key-two"] } }, "test"), ["key-one", "key-two"]);
    assert.deepEqual(providerCredentials({ key: "key-one", apiKey: "key-one" }, "test"), ["key-one"]);
    assert.equal(providerSettings(config, "test").baseURL, "https://a.example/v1");
    for (const value of [[], [""], [null], ["ok", 1], {}, null, "  "]) {
        await assert.rejects(plugin.server(client, { providers: { test: { ...config, key: value } } }));
        await assert.rejects(plugin.server(client, { providers: { test: { ...config, baseURL: value } } }));
    }
    await assert.rejects(plugin.server(client, { providers: { test: { ...config, baseURL: [config.baseURL[0], "https://user:secret@b.example/v1"] } } }));
    await assert.rejects(plugin.server(client, { providers: { test: { ...config, apiKey: "different" } } }), /不一致/);
    assert.equal(createUpstreamFallback({ ...config, key: "single", baseURL: config.baseURL[0] }, "test").identityScope, undefined);
    assert.notEqual(createUpstreamFallback(config, "test").identityScope, createUpstreamFallback({ ...config, key: { id: "pool", keys: ["key-one", "different"] } }, "test").identityScope);
});
test("URLs exhaust before keys; failures move to tail and successful candidates remain first", async () => {
    const router = createUpstreamFallback(config, "test"), calls = [];
    let success = "b:key-two";
    const fetcher = async (url, init) => {
        calls.push(pair(url, init));
        assert.equal(new URL(url).pathname, new URL(url).host === "a.example" ? "/v1/responses/compact" : "/api/responses/compact");
        assert.equal(new URL(url).search, "?mode=test");
        assert.equal(init.body, "body-with-tool-calls");
        assert.equal(init.headers.get("api-key"), null);
        assert.equal(init.headers.get("x-api-key"), null);
        return new Response("answer", { status: calls.at(-1) === success ? 200 : 401 });
    };
    const send = () => router.fetch("https://a.example/v1/responses/compact?mode=test", {
        body: "body-with-tool-calls", headers: { authorization: "Bearer stale", "api-key": "stale", "x-api-key": "stale" },
    }, fetcher);
    await (await send()).text();
    assert.deepEqual(calls.splice(0), ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
    await (await send()).text();
    assert.deepEqual(calls.splice(0), ["b:key-two"]);
    success = "a:key-one";
    await (await send()).text();
    assert.deepEqual(calls.splice(0), ["b:key-two", "a:key-two", "b:key-one", "a:key-one"]);
    await (await send()).text();
    assert.deepEqual(calls, ["a:key-one"]);
});
test("exhaustion is bounded, cancels discarded bodies and preserves final HTTP error", async () => {
    const router = createUpstreamFallback(config, "test"), calls = [], cancelled = [];
    const fetcher = async (url, init) => {
        calls.push(pair(url, init));
        const number = calls.length;
        return new Response(new ReadableStream({ start(sink) { sink.enqueue(new TextEncoder().encode("last failure")); }, cancel() { cancelled.push(number); } }), {
            status: 503, headers: { "retry-after": "1" },
        });
    };
    const response = await router.fetch("https://a.example/v1/models", {}, fetcher);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "1");
    assert.deepEqual(calls, ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
    assert.deepEqual(cancelled, [1, 2, 3]);
    await response.body.cancel();
    calls.length = 0;
    await (await router.fetch("https://a.example/v1/models", {}, async (url, init) => {
        calls.push(pair(url, init));
        return new Response(null, { status: 200 });
    })).text();
    assert.deepEqual(calls, ["a:key-one"], "A full failed cycle returns queues to their initial order");
});
test("network errors fall back but aborts, successful error envelopes and body failures do not", async () => {
    const router = createUpstreamFallback(config, "test"), calls = [];
    await assert.rejects(router.fetch("https://a.example/v1/responses", {}, async (url, init) => {
        calls.push(pair(url, init));
        throw new TypeError("connection failed");
    }), /connection failed/);
    assert.equal(calls.length, 4);
    const controller = new AbortController();
    calls.length = 0;
    await assert.rejects(router.fetch("https://a.example/v1/responses", { signal: controller.signal }, async (url, init) => {
        calls.push(pair(url, init));
        controller.abort();
        throw controller.signal.reason;
    }), { name: "AbortError" });
    assert.deepEqual(calls, ["a:key-one"]);
    calls.length = 0;
    const response = await router.fetch("https://a.example/v1/responses", {}, async (url, init) => {
        calls.push(pair(url, init));
        return Response.json({ error: { message: "upstream error inside HTTP 200" } });
    });
    assert.ok((await response.json()).error);
    assert.deepEqual(calls, ["a:key-one"]);
    const broken = await router.fetch("https://a.example/v1/responses", {}, async () => new Response(new ReadableStream({
        start(sink) { sink.error(new Error("broken SSE")); },
    }), { headers: { "content-type": "text/event-stream" } }));
    await assert.rejects(broken.text(), /broken SSE/);
    await assert.rejects(router.fetch("https://foreign.example/v1/responses", {}, () => assert.fail("must not send credentials")), /configured upstream/);
});
test("Anthropic fallback replaces stale authentication while retaining headers and transport options", async () => {
    const router = createUpstreamFallback({ ...config, protocol: "anthropic" }, "test"), calls = [];
    await router.fetch("https://a.example/v1/messages", {
        headers: { authorization: "Bearer stale", "api-key": "stale", "x-api-key": "stale", "anthropic-version": "test-version", "user-agent": "custom" },
        protocol: "http1.1", tls: { rejectUnauthorized: false },
    }, async (url, init) => {
        calls.push(pair(url, init));
        assert.equal(init.headers.get("authorization"), null);
        assert.equal(init.headers.get("api-key"), null);
        assert.equal(init.headers.get("anthropic-version"), "test-version");
        assert.equal(init.headers.get("user-agent"), "custom");
        assert.equal(init.protocol, "http1.1");
        assert.deepEqual(init.tls, { rejectUnauthorized: false });
        return new Response(null, { status: calls.length === 4 ? 200 : 403 });
    });
    assert.deepEqual(calls, ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
});
test("concurrent requests each attempt every distinct pair at most once", async () => {
    const router = createUpstreamFallback(config, "test"), calls = new Map();
    await Promise.all(["request-1", "request-2", "request-3"].map((body) => router.fetch("https://a.example/v1/responses", { body }, async (url, init) => {
        const seen = calls.get(init.body) ?? [];
        seen.push(pair(url, init));
        calls.set(init.body, seen);
        await new Promise((resolve) => setImmediate(resolve));
        return new Response(null, { status: 503 });
    })));
    for (const seen of calls.values()) {
        assert.equal(seen.length, 4);
        assert.equal(new Set(seen).size, 4);
    }
});
async function mockProvider(t, providers, fetcher) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-fallback-")), original = globalThis.fetch;
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    globalThis.fetch = fetcher;
    const options = { providers: Object.fromEntries(Object.entries(providers).map(([id, entry]) => [id, { ...entry, stateDir: join(stateDir, id) }])) };
    return { options, stateDir, hooks: await plugin.server(client, options) };
}
const reply = () => Response.json({ id: "reply", status: "completed", output: [] });
test("discovery and multiple loaders share queues; provider registrations never contain backup secrets", async (t) => {
    const calls = [];
    const { hooks } = await mockProvider(t, { test: { ...config, models: undefined, icon: "icon" } }, async (url, init) => {
        calls.push(pair(url, init));
        if (calls.at(-1) !== "b:key-two")
            return new Response(null, { status: 503 });
        return String(url).endsWith("/models") ? Response.json({ data: [{ id: "unique-test-model" }] }) : reply();
    });
    const cfg = {};
    await hooks.config(cfg);
    assert.deepEqual(calls.splice(0).slice(0, 4), ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
    assert.doesNotMatch(JSON.stringify(cfg), /key-one|key-two/);
    for (let i = 0; i < 2; i++) {
        const loader = await hooks.auth.loader();
        await (await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: "hello" }) })).text();
    }
    assert.deepEqual(calls, ["b:key-two", "b:key-two"]);
});
test("fallback covers native compaction and inference without repeating session processing", async (t) => {
    const calls = [];
    const { hooks, stateDir } = await mockProvider(t, { test: { ...config, maxMessages: 2, enablePack: false, summary: { enabled: false } } }, async (url, init) => {
        calls.push({ pair: pair(url, init), body: JSON.parse(init.body) });
        if (calls.at(-1).pair !== "b:key-two")
            return new Response(null, { status: 503 });
        if (calls.at(-1).body.input.at(-1).type === "compaction_trigger")
            return Response.json({ id: "compact", status: "completed", output: [{ type: "compaction", encrypted_content: "cipher" }] });
        return reply();
    });
    const loader = await hooks.auth.loader();
    const response = await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: [
                { role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" },
            ] }) });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(calls.map((entry) => entry.pair), ["a:key-one", "b:key-one", "a:key-two", "b:key-two", "b:key-two"]);
    assert.equal(calls.at(-1).body.input[0].type, "compaction");
    const disk = [];
    for (const entry of await readdir(stateDir, { recursive: true, withFileTypes: true }))
        if (entry.isFile())
            disk.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
    assert.doesNotMatch(disk.join(""), /key-one|key-two/);
});
test("foreign summaries share their target's queue with its own loader and isolate provider state", async (t) => {
    const calls = [];
    const source = { baseURL: "https://source.example/v1", key: "source-key", models: { test: {} }, maxMessages: 2,
        responses: { enabled: false }, enablePack: false, summary: { provider: "target" } };
    const target = { ...config, protocol: "chat" };
    const { hooks, options } = await mockProvider(t, { source, target }, async (url, init) => {
        calls.push(pair(url, init));
        if (new URL(url).host === "source.example")
            return reply();
        if (calls.at(-1) !== "b:key-two")
            return new Response(null, { status: 401 });
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: "summary" } }] });
    });
    const loader = await hooks.auth.loader();
    const response = await loader.fetch("https://source.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: [
                { role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" },
            ] }) });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(calls.splice(0), ["a:key-one", "b:key-one", "a:key-two", "b:key-two", "s:source-key"]);
    const targetHooks = await Provider02(client, options), targetLoader = await targetHooks.auth.loader();
    await (await targetLoader.fetch("https://a.example/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "hello" }] }) })).text();
    assert.deepEqual(calls, ["b:key-two"]);
});
test("session chains survive failover but are isolated when the credential pool changes", async (t) => {
    let success = "a:key-one", sequence = 0;
    const calls = [];
    const { hooks, options } = await mockProvider(t, { test: { ...config, maxMessages: 10 } }, async (url, init) => {
        calls.push(pair(url, init));
        if (calls.at(-1) !== success)
            return new Response(null, { status: 503 });
        return Response.json({ id: `response-${++sequence}`, status: "completed", output: [] });
    });
    const loader = await hooks.auth.loader();
    const send = (transport, previous) => transport.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({
            model: "test", input: [{ role: "user", content: "hello" }], ...(previous ? { previous_response_id: previous } : {}),
        }) });
    const first = await (await send(loader)).json();
    success = "b:key-two";
    const second = await send(loader, first.id);
    assert.equal(second.status, 200);
    assert.equal((await second.json()).id, "response-2");
    assert.deepEqual(calls, ["a:key-one", "a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
    const changed = await plugin.server(client, { providers: { test: { ...options.providers.test, key: { id: "pool", keys: ["key-one", "key-two", "key-three"] } } } });
    const isolated = await send(await changed.auth.loader(), first.id);
    assert.equal(isolated.status, 409);
    assert.equal((await isolated.json()).error.code, "unknown_response_chain");
});
test("request-level idle timeout stops fallback without trying another candidate", async (t) => {
    let calls = 0;
    const { hooks } = await mockProvider(t, { test: { ...config, timeoutMs: 100 } }, (url, init) => {
        calls++;
        return new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    });
    // The transport deliberately unrefs deadline timers; keep this synthetic
    // network request alive just as a real socket would.
    const keepAlive = setTimeout(() => { }, 2000);
    try {
        const loader = await hooks.auth.loader();
        const response = await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: "hello" }) });
        assert.equal(response.status, 502);
        await response.text();
        assert.equal(calls, 1);
    }
    finally {
        clearTimeout(keepAlive);
    }
});
test("compaction errors redact all fallback credentials, not just the initial key", async (t) => {
    const { hooks } = await mockProvider(t, { test: { ...config, maxMessages: 2, enablePack: false, summary: { enabled: false } } }, async () => Response.json({ error: { message: "key-one and key-two must remain private" } }, { status: 403 }));
    const loader = await hooks.auth.loader();
    const response = await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: [
                { role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" },
            ] }) });
    assert.equal(response.status, 422);
    const body = await response.text();
    assert.match(body, /REDACTED/);
    assert.doesNotMatch(body, /key-one|key-two/);
});
test("affinity overrides only key order and only publishes HTTP-successful keys", async () => {
    const router = createUpstreamFallback(config, "test"), calls = [], changes = [];
    const affinity = { onSuccess: (binding) => changes.push(binding) };
    let success = "b:key-two";
    const send = (context = affinity) => router.fetch("https://a.example/v1/responses", {}, async (url, init) => {
        calls.push(pair(url, init));
        assert.equal(Object.hasOwn(init, "affinity"), false);
        return new Response(null, { status: calls.at(-1) === success ? 200 : 503 });
    }, context);
    await send();
    assert.deepEqual(calls.splice(0), ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
    assert.equal(changes.length, 1);
    assert.doesNotMatch(JSON.stringify(affinity), /key-one|key-two/);
    success = "a:key-one";
    await send({}); // Another session changes the shared queues.
    calls.length = 0;
    success = "a:key-two";
    await send();
    assert.deepEqual(calls.splice(0), ["a:key-two"]);
    success = "a:key-one";
    await send();
    assert.deepEqual(calls.splice(0), ["a:key-two", "b:key-two", "a:key-one"]);
    assert.equal(changes.length, 2);
    const binding = affinity.binding;
    success = "unavailable";
    await send();
    assert.deepEqual(affinity.binding, binding);
    assert.equal(changes.length, 2, "failed keys must never replace the successful binding");
});
test("affinity context is scope-bound and concurrent requests never exchange bindings", async () => {
    const router = createUpstreamFallback(config, "test"), contexts = [{}, {}];
    await Promise.all(contexts.map((context, index) => router.fetch("https://a.example/v1/responses", {}, async (url, init) => {
        await new Promise((resolve) => setImmediate(resolve));
        return new Response(null, { status: pair(url, init).endsWith(index ? "key-two" : "key-one") ? 200 : 403 });
    }, context)));
    assert.notEqual(contexts[0].binding.key, contexts[1].binding.key);
    const changed = createUpstreamFallback({ ...config, key: { id: "pool", keys: ["key-one", "key-two", "key-three"] } }, "test"), calls = [];
    await changed.fetch("https://a.example/v1/responses", {}, async (url, init) => {
        calls.push(pair(url, init));
        return new Response(null);
    }, contexts[1]);
    assert.deepEqual(calls, ["a:key-one"], "a stale scope cannot select the old key index or digest");
});
async function affinityFixture(t, policy = {}, providerConfig = config, foreign) {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-affinity-"));
    const protocol = providerConfig.protocol ?? "responses", endpoint = protocol === "responses" ? "responses" : protocol === "chat" ? "chat/completions" : "messages";
    const url = "https://a.example/v1/" + endpoint, calls = [], allowed = new Map();
    let transport, sequence = 0, intercept;
    const options = { providers: { test: { protocol, ...policy, stateful: { enabled: true, url, ...policy.stateful } } } };
    const fetcher = async (target, init) => {
        const body = init.body ? JSON.parse(init.body) : undefined;
        const call = { pair: pair(target, init), url: String(target), body, headers: init.headers };
        calls.push(call);
        const override = await intercept?.(call);
        if (override)
            return override;
        const key = allowed.get(body?.metadata?.label);
        if (key && !call.pair.endsWith(key))
            return new Response(null, { status: 503 });
        if (body?.input?.at(-1)?.type === "compaction_trigger" || call.url.endsWith("/compact"))
            return Response.json({ id: "compact", object: "response.compaction", status: "completed", output: [{ type: "compaction", encrypted_content: "cipher" }] });
        if (call.url.endsWith("/items"))
            return Response.json({ data: [], has_more: false });
        if (call.url.endsWith("/conversations"))
            return Response.json({ id: "conv_created" });
        if (protocol === "chat")
            return Response.json({ choices: [{ finish_reason: "stop", message: { content: "reply" } }] });
        if (protocol === "anthropic")
            return Response.json({ type: "message", content: [{ type: "text", text: "reply" }], stop_reason: "end_turn" });
        return Response.json({ id: `reply-${++sequence}`, status: "completed", output: [] });
    };
    const restart = async (nextConfig = providerConfig) => {
        await transport?.close();
        const summaryProviders = { test: nextConfig, ...(foreign ? { target: foreign } : {}) };
        transport = await createSessionTransport(options, { stateDir, summaryProviders, fetchImpl: fetcher });
    };
    await restart();
    const send = (body = {}, headers = {}, path = endpoint, method = "POST") => transport.fetch("test", "https://a.example/v1/" + path, {
        method, headers: { authorization: "Bearer stable-account", ...headers },
        body: method === "GET" ? undefined : JSON.stringify({ model: "test", ...(protocol === "responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }), ...body }),
    });
    const turn = async (...args) => { const response = await send(...args), text = await response.text(); assert.equal(response.status, 200, text); return JSON.parse(text); };
    const records = async () => Promise.all((await readdir(stateDir)).filter((name) => name.endsWith(".json")).map(async (name) => JSON.parse(await readFile(join(stateDir, name), "utf8"))));
    t.after(async () => { await transport.close(); await rm(stateDir, { recursive: true, force: true }); });
    return { calls, allowed, send, turn, restart, records, intercept(fn) { intercept = fn; } };
}
for (const protocol of ["responses", "chat", "anthropic"]) {
    test(`${protocol} sessions retain independent keys across failures, routing rotation and restart`, async (t) => {
        const f = await affinityFixture(t, { stateful: { maxRequests: 1 } }, { ...config, protocol });
        const send = (session, label = session) => f.turn({ session_id: session, metadata: { label } });
        await send("A");
        f.allowed.set("B", "key-two");
        await send("B");
        f.calls.length = 0;
        await send("A");
        await send("B");
        assert.deepEqual(f.calls.map((c) => c.pair.split(":")[1]), ["key-one", "key-two"]);
        f.allowed.set("A", "key-two");
        f.calls.length = 0;
        await send("A");
        assert.deepEqual(f.calls.map((c) => c.pair.split(":")[1]), ["key-one", "key-one", "key-two"]);
        await f.restart();
        f.allowed.clear();
        f.calls.length = 0;
        await send("A");
        await send("B");
        assert.deepEqual(f.calls.map((c) => c.pair), ["a:key-two", "a:key-two"]);
        const disk = JSON.stringify(await f.records());
        assert.doesNotMatch(disk, /key-one|key-two|stable-account/);
    });
}
test("Responses chains without session IDs retain affinity for continuation, retrieval and compaction", async (t) => {
    const f = await affinityFixture(t, { maxMessages: 2, enablePack: false, summary: { enabled: false } });
    const first = await f.turn();
    f.allowed.set("other", "key-two");
    await f.turn({ session_id: "other", metadata: { label: "other" } });
    await f.restart();
    f.calls.length = 0;
    await f.turn({ previous_response_id: first.id, input: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }] });
    assert.ok(f.calls.some((c) => c.body?.input?.at(-1)?.type === "compaction_trigger"));
    assert.ok(f.calls.every((c) => c.pair.endsWith("key-one")));
    f.allowed.set("other", "key-two");
    await f.turn({ session_id: "other", metadata: { label: "other" } });
    f.calls.length = 0;
    await f.turn({}, {}, "responses/" + first.id, "GET");
    assert.equal(f.calls[0].pair.split(":")[1], "key-one");
});
test("anonymous store:false requests neither inherit another session binding nor leave affinity files", async (t) => {
    const f = await affinityFixture(t);
    await f.turn({ session_id: "A" });
    f.allowed.set("B", "key-two");
    await f.turn({ session_id: "B", metadata: { label: "B" } });
    const before = (await f.records()).filter((r) => r.kind === "affinity").length;
    f.calls.length = 0;
    await f.turn({ store: false });
    await f.turn({ store: false });
    assert.ok(f.calls.every((c) => c.pair.endsWith("key-two")), "anonymous requests follow the shared queue, not a guessed session");
    assert.equal((await f.records()).filter((r) => r.kind === "affinity").length, before);
});
test("concurrent sessions bind their own successful key and pool changes invalidate persisted affinity", async (t) => {
    const f = await affinityFixture(t);
    f.allowed.set("A", "key-one");
    f.allowed.set("B", "key-two");
    await Promise.all(["A", "B"].map((id) => f.turn({ session_id: id, metadata: { label: id } })));
    f.allowed.clear();
    f.calls.length = 0;
    await Promise.all(["A", "B"].map((id) => f.turn({ session_id: id, metadata: { label: id } })));
    assert.equal(f.calls.find((c) => c.body.metadata.label === "A").pair.split(":")[1], "key-one");
    assert.equal(f.calls.find((c) => c.body.metadata.label === "B").pair.split(":")[1], "key-two");
    await f.restart({ ...config, key: { id: "pool", keys: ["key-one", "key-two", "replacement"] } });
    f.calls.length = 0;
    await f.turn({ session_id: "B" });
    assert.equal(f.calls[0].pair, "a:key-one");
});
test("native compaction, standalone compact and subsequent inference use the session key", async (t) => {
    const f = await affinityFixture(t, { maxMessages: 2, enablePack: false, summary: { enabled: false } });
    await f.turn({ session_id: "A" });
    f.allowed.set("B", "key-two");
    await f.turn({ session_id: "B", metadata: { label: "B" } });
    f.intercept((call) => call.pair.endsWith("key-one") ? new Response(null, { status: 503 })
        : call.body?.input?.at(-1)?.type === "compaction_trigger" ? new Response(null, { status: 200 }) : undefined);
    f.calls.length = 0;
    await f.turn({ session_id: "A", input: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }] });
    assert.ok(f.calls.some((c) => c.url.endsWith("/compact")));
    const successCalls = f.calls.filter((c) => c.pair.endsWith("key-two"));
    assert.ok(successCalls.length >= 3);
    const id = successCalls[0].headers.get("session-id");
    assert.ok(id && id !== "A");
    assert.ok(successCalls.every((c) => c.headers.get("session-id") === id), "compact and inference inherit the native trigger's new generation");
});
test("external summaries do not borrow or overwrite the source session affinity", async (t) => {
    const foreign = { ...config, baseURL: "https://summary.example/v1", protocol: "chat", headers: { "x-agent-override": "target" } };
    const f = await affinityFixture(t, { maxMessages: 2, responses: { enabled: false }, enablePack: false, summary: { provider: "target" } }, config, foreign);
    f.allowed.set("A", "key-two");
    await f.turn({ session_id: "A", metadata: { label: "A" } });
    f.intercept((call) => call.url.includes("summary.example") ? Response.json({ choices: [{ finish_reason: "stop", message: { content: "summary" } }] }) : undefined);
    f.calls.length = 0;
    await f.turn({ session_id: "A", input: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }] }, { "x-agent-forwarded": "agent-value", "x-agent-override": "agent-value" });
    assert.equal(f.calls[0].pair, "s:key-one", "foreign summary starts at its own queue");
    assert.equal(f.calls.at(-1).pair.split(":")[1], "key-two");
    assert.equal(f.calls[0].headers.get("x-agent-forwarded"), "agent-value");
    assert.equal(f.calls[0].headers.get("x-agent-override"), "target", "target configuration overrides the Agent header");
    assert.equal(f.calls[0].headers.get("session-id"), null, "foreign summary never inherits source session headers");
    assert.ok(f.calls.at(-1).headers.get("session-id"));
});
test("alpha search follows explicit session affinity while untracked management follows shared fallback", async (t) => {
    const f = await affinityFixture(t, { enableAlphaSearch: true });
    await f.turn({ session_id: "A" });
    f.allowed.set("B", "key-two");
    await f.turn({ session_id: "B", metadata: { label: "B" } });
    f.calls.length = 0;
    await f.turn({ session_id: "A" }, {}, "alpha/search");
    assert.equal(f.calls[0].pair.split(":")[1], "key-one");
    f.calls.length = 0;
    await f.turn({}, {}, "models", "GET");
    assert.equal(f.calls[0].pair.split(":")[1], "key-two");
    assert.equal(f.calls[0].headers.get("session-id"), null, "untracked management does not invent a session");
});
test("created conversations preserve their owning key for inference and management after restart", async (t) => {
    const f = await affinityFixture(t);
    f.allowed.set("B", "key-two");
    await f.turn({ session_id: "B", metadata: { label: "B" } });
    const created = await f.turn({ items: [] }, {}, "conversations");
    f.allowed.set("A", "key-one");
    await f.turn({ session_id: "A", metadata: { label: "A" } });
    f.calls.length = 0;
    await f.turn({ conversation: created.id });
    assert.equal(f.calls[0].pair.split(":")[1], "key-two");
    await f.restart();
    f.calls.length = 0;
    await f.turn({}, {}, "conversations/" + created.id, "GET");
    assert.equal(f.calls[0].pair, "a:key-two");
});
test("HTTP 200 SSE error responses retain affinity without claiming model completion", async (t) => {
    const f = await affinityFixture(t);
    f.allowed.set("stream", "key-two");
    f.intercept((call) => call.body?.metadata?.label === "stream" && call.pair.endsWith("key-two")
        ? new Response('data: {"type":"error","error":{"message":"failed after headers"}}\n\n', { headers: { "content-type": "text/event-stream" } }) : undefined);
    const response = await f.send({ session_id: "stream", metadata: { label: "stream" }, stream: true });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /failed after headers/);
    const successfulId = f.calls.at(-1).headers.get("session-id");
    assert.ok(successfulId && successfulId !== "stream");
    assert.equal((await f.records()).filter((r) => r.kind === "session").length, 0, "failed inference cannot commit session counters");
    await f.restart();
    f.intercept(undefined);
    f.allowed.clear();
    f.calls.length = 0;
    await f.turn({ session_id: "stream" });
    assert.equal(f.calls[0].pair, "a:key-two", "HTTP success, not SSE completion, defines fallback success");
    assert.equal(f.calls[0].headers.get("session-id"), successfulId);
});
test("encrypted replay prefixes stay within their session and successful key", async (t) => {
    const f = await affinityFixture(t, { maxMessages: 2 });
    const input = [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }];
    const send = (id) => f.turn({ session_id: id, metadata: { label: id }, input, store: false });
    f.allowed.set("A", "key-one");
    await send("A");
    f.allowed.set("B", "key-two");
    await send("B");
    assert.equal(f.calls.filter((c) => c.body?.input?.at(-1)?.type === "compaction_trigger").length, 2);
    await f.restart();
    f.calls.length = 0;
    await send("A");
    assert.equal(f.calls.length, 1, "a stable session can reuse its compacted prefix after restart");
    assert.equal(f.calls[0].body.input[0].type, "compaction");
    // Rotate A's successful key using a short request, then replay its old history.
    f.allowed.set("A", "key-two");
    await f.turn({ session_id: "A", metadata: { label: "A" } });
    f.calls.length = 0;
    await send("A");
    assert.ok(f.calls.some((c) => c.body?.input?.at(-1)?.type === "compaction_trigger"), "a different key must not consume the old encrypted prefix");
    const before = await f.records();
    await f.turn({ input, store: false });
    await f.turn({ input, store: false });
    const after = await f.records();
    assert.equal(after.length, before.length, "anonymous compacted requests must not leave unreachable affinity or prefix records");
});
for (const protocol of ["responses", "chat", "anthropic"]) {
    test(`${protocol} changes session generation before crossing keys and commits only a successful candidate`, async (t) => {
        const f = await affinityFixture(t, {}, { ...config, protocol });
        const headers = { "session-id": "client", "thread-id": "thread", "x-codex-turn-state": "old-turn" };
        const body = { session_id: "client", conversation_id: "thread", prompt_cache_key: "cache", metadata: { session_id: "client", label: "switch" } };
        await f.turn(body, headers);
        f.calls.length = 0;
        f.intercept((c) => c.pair.endsWith("key-one") || c.pair === "a:key-two" ? new Response(null, { status: 503 }) : undefined);
        await f.turn(body, headers);
        assert.deepEqual(f.calls.map((c) => c.pair), ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
        assert.ok(f.calls.slice(0, 2).every((c) => c.headers.get("session-id") === "client"));
        const id = f.calls[2].headers.get("session-id");
        assert.match(id, /^[0-9a-f-]{36}$/);
        assert.notEqual(id, "client");
        for (const c of f.calls.slice(2)) {
            for (const name of ["session-id", "session_id", "thread-id"])
                assert.equal(c.headers.get(name), id);
            assert.equal(c.headers.get("x-codex-turn-state"), null);
            for (const field of ["session_id", "conversation_id", "prompt_cache_key"])
                assert.equal(c.body[field], id);
            assert.equal(c.body.metadata.session_id, id);
            assert.equal(c.body.metadata.label, "switch");
        }
        const before = JSON.stringify((await f.records()).filter((r) => r.kind === "affinity"));
        f.calls.length = 0;
        f.intercept(() => new Response(null, { status: 503 }));
        const failed = await f.send(body, headers);
        assert.equal(failed.status, 503);
        await failed.text();
        assert.ok(f.calls.slice(0, 2).every((c) => c.headers.get("session-id") === id));
        const failedId = f.calls[2].headers.get("session-id");
        assert.notEqual(failedId, id);
        assert.equal(f.calls[3].headers.get("session-id"), failedId);
        assert.equal(JSON.stringify((await f.records()).filter((r) => r.kind === "affinity")), before);
        await f.restart();
        f.intercept(undefined);
        f.calls.length = 0;
        await f.turn(body, headers);
        assert.equal(f.calls[0].pair, "a:key-two");
        assert.equal(f.calls[0].headers.get("session-id"), id);
        assert.equal(f.calls[0].body.session_id, id);
    });
    test(`${protocol} key failover starts a fresh request counter rather than inheriting the old generation`, async (t) => {
        const f = await affinityFixture(t, { stateful: { maxRequests: 3 } }, { ...config, protocol });
        const body = { session_id: "counted", metadata: { label: "counted" } };
        await f.turn(body);
        await f.turn(body);
        f.allowed.set("counted", "key-two");
        await f.turn(body);
        const id = f.calls.at(-1).headers.get("session-id");
        assert.ok(id && id !== "counted");
        for (let i = 0; i < 2; i++) {
            f.calls.length = 0;
            await f.turn(body);
            assert.equal(f.calls[0].headers.get("session-id"), id, "new key still owns the remaining turns of its fresh generation");
        }
        await f.restart();
        f.calls.length = 0;
        await f.turn(body);
        assert.notEqual(f.calls[0].headers.get("session-id"), id, "the new generation rotates only after its own third completed turn");
    });
    test(`${protocol} maxRequests advances a bound generation without later restoring its old ID`, async (t) => {
        const f = await affinityFixture(t, { stateful: { maxRequests: 2 } }, { ...config, protocol });
        const body = { session_id: "limited", metadata: { label: "limited" } };
        f.allowed.set("limited", "key-two");
        await f.turn(body);
        const first = f.calls.at(-1).headers.get("session-id");
        assert.ok(first && first !== "limited");
        f.calls.length = 0;
        await f.turn(body);
        assert.equal(f.calls[0].headers.get("session-id"), first);
        f.calls.length = 0;
        await f.turn(body);
        const second = f.calls[0].headers.get("session-id");
        assert.ok(second && second !== first);
        await f.restart();
        f.allowed.clear();
        f.calls.length = 0;
        await f.turn(body);
        assert.equal(f.calls[0].pair, "a:key-two");
        assert.equal(f.calls[0].headers.get("session-id"), second);
    });
}
test("HTTP 200 failed Responses commits the new binding without old-generation counters", async (t) => {
    const f = await affinityFixture(t, { stateful: { maxRequests: 3 } });
    const body = { session_id: "failed-status", metadata: { label: "failed-status" } };
    await f.turn(body);
    await f.turn(body);
    f.allowed.set("failed-status", "key-two");
    f.intercept((c) => c.pair.endsWith("key-two") ? Response.json({ id: "failed-reply", status: "failed", output: [] }) : undefined);
    const reply = await f.turn(body);
    assert.equal(reply.status, "failed");
    const id = f.calls.at(-1).headers.get("session-id");
    assert.ok(id && id !== "failed-status");
    const record = (await f.records()).find((r) => r.kind === "response" && r.id === "failed-reply");
    assert.equal(record.value.upstreamSessionId, id);
    assert.equal(record.value.requests, 0);
    await f.restart();
    f.intercept(undefined);
    for (let i = 0; i < 3; i++) {
        f.calls.length = 0;
        await f.turn({ previous_response_id: i === 0 ? reply.id : undefined, ...body });
        assert.equal(f.calls[0].headers.get("session-id"), id, "failed HTTPok does not consume a turn of the new generation");
    }
    f.calls.length = 0;
    await f.turn(body);
    assert.notEqual(f.calls[0].headers.get("session-id"), id);
});
test("same-key URL fallback retains its session ID and alpha search shares successful key generations", async (t) => {
    const f = await affinityFixture(t, { enableAlphaSearch: true });
    const body = { session_id: "alpha" }, headers = { "session-id": "alpha" };
    f.intercept((c) => c.pair === "a:key-one" ? new Response(null, { status: 503 }) : undefined);
    await f.turn(body, headers);
    assert.deepEqual(f.calls.map((c) => c.pair), ["a:key-one", "b:key-one"]);
    assert.ok(f.calls.every((c) => c.headers.get("session-id") === "alpha"));
    f.calls.length = 0;
    f.intercept((c) => c.pair.endsWith("key-one") ? new Response(null, { status: 503 }) : undefined);
    await f.turn(body, headers, "alpha/search");
    const id = f.calls.at(-1).headers.get("session-id");
    assert.ok(id && id !== "alpha");
    f.calls.length = 0;
    await f.turn(body, headers);
    assert.equal(f.calls[0].headers.get("session-id"), id);
    assert.equal(f.calls[0].body.session_id, id);
    await f.restart();
    f.intercept(undefined);
    f.calls.length = 0;
    await f.turn(body, headers, "alpha/search");
    assert.equal(f.calls[0].headers.get("session-id"), id);
});
