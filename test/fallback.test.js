import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { Provider02 } from "../autocompact.provider.js";
import { providerBaseURLs, providerCredentials, providerSettings } from "../lib/provider-config.js";
import { createUpstreamFallback } from "../lib/upstream-fallback.js";

const config = { baseURL: ["https://a.example/v1", "https://b.example/api"], key: ["key-one", "key-two"], models: { test: {} } };
const client = { client: { auth: { set: async () => {} } } };
const pair = (url, init) => `${new URL(url).host[0]}:${init.headers.get("authorization")?.replace("Bearer ", "") ?? init.headers.get("x-api-key")}`;

test("list configuration validates every entry, normalizes duplicates and preserves scalar compatibility", async () => {
  assert.deepEqual(providerBaseURLs({ baseURL: ["https://a.example/v1/", " https://a.example/v1 "] }), ["https://a.example/v1/"]);
  assert.deepEqual(providerCredentials({ apiKey: [" key-one ", "key-one", "key-two"] }, "test"), ["key-one", "key-two"]);
  assert.deepEqual(providerCredentials({ key: "key-one", apiKey: ["key-one"] }, "test"), ["key-one"]);
  assert.equal(providerSettings(config, "test").baseURL, "https://a.example/v1");
  for (const value of [[], [""], [null], ["ok", 1], {}, null, "  "]) {
    await assert.rejects(plugin.server(client, { providers: { test: { ...config, key: value } } }));
    await assert.rejects(plugin.server(client, { providers: { test: { ...config, baseURL: value } } }));
  }
  await assert.rejects(plugin.server(client, { providers: { test: { ...config, baseURL: [config.baseURL[0], "https://user:secret@b.example/v1"] } } }));
  await assert.rejects(plugin.server(client, { providers: { test: { ...config, apiKey: ["key-two", "key-one"] } } }), /不一致/);
  assert.equal(createUpstreamFallback({ ...config, key: "single", baseURL: config.baseURL[0] }, "test").identityScope, undefined);
  assert.notEqual(createUpstreamFallback(config, "test").identityScope,
    createUpstreamFallback({ ...config, key: ["key-one", "different"] }, "test").identityScope);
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
  assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "1");
  assert.deepEqual(calls, ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
  assert.deepEqual(cancelled, [1, 2, 3]);
  await response.body.cancel();
  calls.length = 0;
  await (await router.fetch("https://a.example/v1/models", {}, async (url, init) => {
    calls.push(pair(url, init)); return new Response(null, { status: 200 });
  })).text();
  assert.deepEqual(calls, ["a:key-one"], "A full failed cycle returns queues to their initial order");
});

test("network errors fall back but aborts, successful error envelopes and body failures do not", async () => {
  const router = createUpstreamFallback(config, "test"), calls = [];
  await assert.rejects(router.fetch("https://a.example/v1/responses", {}, async (url, init) => {
    calls.push(pair(url, init)); throw new TypeError("connection failed");
  }), /connection failed/);
  assert.equal(calls.length, 4);
  const controller = new AbortController();
  calls.length = 0;
  await assert.rejects(router.fetch("https://a.example/v1/responses", { signal: controller.signal }, async (url, init) => {
    calls.push(pair(url, init)); controller.abort(); throw controller.signal.reason;
  }), { name: "AbortError" });
  assert.deepEqual(calls, ["a:key-one"]);
  calls.length = 0;
  const response = await router.fetch("https://a.example/v1/responses", {}, async (url, init) => {
    calls.push(pair(url, init)); return Response.json({ error: { message: "upstream error inside HTTP 200" } });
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
    assert.equal(init.protocol, "http1.1"); assert.deepEqual(init.tls, { rejectUnauthorized: false });
    return new Response(null, { status: calls.length === 4 ? 200 : 403 });
  });
  assert.deepEqual(calls, ["a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
});

test("concurrent requests each attempt every distinct pair at most once", async () => {
  const router = createUpstreamFallback(config, "test"), calls = new Map();
  await Promise.all(["request-1", "request-2", "request-3"].map((body) => router.fetch("https://a.example/v1/responses", { body }, async (url, init) => {
    const seen = calls.get(init.body) ?? [];
    seen.push(pair(url, init)); calls.set(init.body, seen);
    await new Promise((resolve) => setImmediate(resolve));
    return new Response(null, { status: 503 });
  })));
  for (const seen of calls.values()) { assert.equal(seen.length, 4); assert.equal(new Set(seen).size, 4); }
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
    if (calls.at(-1) !== "b:key-two") return new Response(null, { status: 503 });
    return String(url).endsWith("/models") ? Response.json({ data: [{ id: "unique-test-model" }] }) : reply();
  });
  const cfg = {}; await hooks.config(cfg);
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
    if (calls.at(-1).pair !== "b:key-two") return new Response(null, { status: 503 });
    if (calls.at(-1).body.input.at(-1).type === "compaction_trigger") return Response.json({ id: "compact", status: "completed", output: [{ type: "compaction", encrypted_content: "cipher" }] });
    return reply();
  });
  const loader = await hooks.auth.loader();
  const response = await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: [
    { role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" },
  ] }) });
  assert.equal(response.status, 200); await response.text();
  assert.deepEqual(calls.map((entry) => entry.pair), ["a:key-one", "b:key-one", "a:key-two", "b:key-two", "b:key-two"]);
  assert.equal(calls.at(-1).body.input[0].type, "compaction");
  const disk = [];
  for (const entry of await readdir(stateDir, { recursive: true, withFileTypes: true })) if (entry.isFile()) disk.push(await readFile(join(entry.parentPath, entry.name), "utf8"));
  assert.doesNotMatch(disk.join(""), /key-one|key-two/);
});

test("foreign summaries share their target's queue with its own loader and isolate provider state", async (t) => {
  const calls = [];
  const source = { baseURL: "https://source.example/v1", key: "source-key", models: { test: {} }, maxMessages: 2,
    responses: { enabled: false }, enablePack: false, summary: { provider: "target" } };
  const target = { ...config, protocol: "chat" };
  const { hooks, options } = await mockProvider(t, { source, target }, async (url, init) => {
    calls.push(pair(url, init));
    if (new URL(url).host === "source.example") return reply();
    if (calls.at(-1) !== "b:key-two") return new Response(null, { status: 401 });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "summary" } }] });
  });
  const loader = await hooks.auth.loader();
  const response = await loader.fetch("https://source.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: [
    { role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" },
  ] }) });
  assert.equal(response.status, 200); await response.text();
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
    if (calls.at(-1) !== success) return new Response(null, { status: 503 });
    return Response.json({ id: `response-${++sequence}`, status: "completed", output: [] });
  });
  const loader = await hooks.auth.loader();
  const send = (transport, previous) => transport.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({
    model: "test", input: [{ role: "user", content: "hello" }], ...(previous ? { previous_response_id: previous } : {}),
  }) });
  const first = await (await send(loader)).json();
  success = "b:key-two";
  const second = await send(loader, first.id);
  assert.equal(second.status, 200); assert.equal((await second.json()).id, "response-2");
  assert.deepEqual(calls, ["a:key-one", "a:key-one", "b:key-one", "a:key-two", "b:key-two"]);
  const changed = await plugin.server(client, { providers: { test: { ...options.providers.test, key: ["key-one", "key-two", "key-three"] } } });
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
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    const loader = await hooks.auth.loader();
    const response = await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: "hello" }) });
    assert.equal(response.status, 502); await response.text();
    assert.equal(calls, 1);
  } finally { clearTimeout(keepAlive); }
});

test("compaction errors redact all fallback credentials, not just the initial key", async (t) => {
  const { hooks } = await mockProvider(t, { test: { ...config, maxMessages: 2, enablePack: false, summary: { enabled: false } } }, async () =>
    Response.json({ error: { message: "key-one and key-two must remain private" } }, { status: 403 }));
  const loader = await hooks.auth.loader();
  const response = await loader.fetch("https://a.example/v1/responses", { method: "POST", body: JSON.stringify({ model: "test", input: [
    { role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" },
  ] }) });
  assert.equal(response.status, 422);
  const body = await response.text();
  assert.match(body, /REDACTED/); assert.doesNotMatch(body, /key-one|key-two/);
});
