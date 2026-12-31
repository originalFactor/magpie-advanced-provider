import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRuntime } from "../lib/provider-runtime.ts";

const signal = () => new AbortController().signal;

test("missing host model markers restore only unambiguous account-scoped headers and preserve bodies", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-model-fallback-"));
  const previous = globalThis.fetch;
  const received: { secret: string | null; bytes: Uint8Array }[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    received.push({ secret: request.headers.get("x-secret"), bytes: new Uint8Array(await request.arrayBuffer()) });
    return Response.json({ data: [] });
  };
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: "https://example.test/v1", stateDir: directory,
    key: [{ id: "one", key: "secret-one" }, { id: "two", key: "secret-two" }],
    models: {
      image: { id: "wire-image", headers: { "x-secret": "image" } },
      alias_a: { id: "shared", keys: "one", headers: { "x-secret": "one" } },
      alias_b: { id: "shared", keys: "two", headers: { "x-secret": "two" } },
      collision: { id: "wire-image", keys: "one", headers: { "x-secret": "different" } },
      same_a: { id: "same", headers: { "X-Secret": "equal" } },
      same_b: { id: "same", headers: { "x-secret": "equal" } },
    },
  } } });
  t.after(async () => { await runtime.retire(); globalThis.fetch = previous; await rm(directory, { recursive: true, force: true }); });
  const forward = (key: string, body: string | FormData, marker?: string) => runtime.forward("a", key,
    new Request(`http://127.0.0.1/internal/providers/a/accounts/${key}/v1/images/edits`, {
      method: "POST", headers: { ...(typeof body === "string" ? { "content-type": "application/json" } : {}),
        ...(marker ? { "x-advanced-provider-model": marker } : {}) }, body,
    }));
  const consume = async (response: Response) => { assert.equal(response.status, 200); await response.json(); };
  const json = '{"model":"wire-image","prompt":"keep raw bytes"}';
  await consume(await forward("two", json));
  assert.equal(received.at(-1)!.secret, "image");
  assert.equal(new TextDecoder().decode(received.at(-1)!.bytes), json);
  for (const key of ["one", "two"]) {
    await consume(await forward(key, '{"model":"shared"}'));
    assert.equal(received.at(-1)!.secret, key);
  }
  await consume(await forward("one", '{"model":"same"}'));
  assert.equal(received.at(-1)!.secret, "equal");
  const count = received.length;
  const ambiguous = await forward("one", json);
  assert.equal(ambiguous.status, 400);
  assert.match(await ambiguous.text(), /无法确定模型请求头/);
  assert.equal(received.length, count);
  await consume(await forward("one", json, "image"));
  assert.equal(received.at(-1)!.secret, "image");
  const form = new FormData();
  form.set("model", "wire-image");
  const binary = new Uint8Array([0, 255, 128, 13, 10, 42]);
  form.set("image", new Blob([binary]), "raw.bin");
  await consume(await forward("two", form));
  assert.equal(received.at(-1)!.secret, "image");
  assert.ok(Buffer.from(received.at(-1)!.bytes).includes(Buffer.from(binary)));
  assert.equal((await forward("two", '{invalid')).status, 400);
});

test("preparation validates every enabled account and summary before activation", async () => {
  assert.throws(() => prepareRuntime({ providers: { a: {} } }));
  assert.throws(() => prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "fake", models: ["m"], summary: { provider: "missing" } } } }));
  const runtime = prepareRuntime({ providers: { a: { enabled: false } } });
  assert.deepEqual(runtime.slots, [null]);
  await runtime.retire();
});

test("public models retain metadata, isolate accounts and replace private headers", async () => {
  const runtime = prepareRuntime({ providers: { a: {
    baseURL: "https://example.test/v1", key: [{ id: "one", key: "secret-one" }, { id: "two", key: "secret-two" }],
    models: { alias: { id: "upstream", keys: "one", headers: { "x-secret": "private" }, options: { custom: true }, variants: { high: { budget: 100 } } }, common: {} },
  } } });
  const first = await runtime.models("a", "one", signal());
  assert.deepEqual(first.alias.headers, { "x-advanced-provider-model": "alias" });
  assert.deepEqual(first.alias.options, { custom: true });
  assert.deepEqual(first.alias.variants, { high: { budget: 100 } });
  assert.ok(!("keys" in first.alias));
  assert.deepEqual(Object.keys(await runtime.models("a", "two", signal())), ["common"]);
  const request = new Request("http://127.0.0.1/internal/providers/a/accounts/two/v1/responses", { method: "POST", headers: { "x-advanced-provider-model": "alias" }, body: "{}" });
  assert.equal((await runtime.forward("a", "two", request)).status, 403);
  await runtime.retire();
  await assert.rejects(runtime.models("a", "one", signal()), /停用/);
});

test("model previews reuse the TTL cache and force refresh bypasses it", async t => {
  const previous = globalThis.fetch;
  let modelRequests = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === "https://pi.dev/api/models") return Response.json({});
    assert.equal(url, "https://preview.example/v1/models");
    modelRequests++;
    return Response.json({ data: [{ id: "model-" + modelRequests }] });
  };
  const runtime = prepareRuntime({ catalogCacheHours: 24, providers: { preview: {
    baseURL: "https://preview.example/v1", key: "preview-key", modelCacheHours: 24,
  } } });
  t.after(async () => { await runtime.retire(); globalThis.fetch = previous; });

  assert.deepEqual(Object.keys(await runtime.previewModels("preview", signal())), ["model-1"]);
  assert.deepEqual(Object.keys(await runtime.previewModels("preview", signal())), ["model-1"]);
  assert.deepEqual(Object.keys(await runtime.previewModels("preview", signal(), true, false)), ["model-2"]);
  assert.equal(modelRequests, 2);
});

test("重启后恢复余额、模型和 Pi 目录，过期先返回快照，后台更新后按凭据隔离", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const directory = await mkdtemp(join(tmpdir(), "provider-cache-"));
  const previous = globalThis.fetch;
  const calls = { catalog: 0, models: 0, balance: 0 };
  let gate = Promise.withResolvers<void>();
  gate.resolve();
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    await gate.promise;
    if (url.host === "pi.dev") {
      const name = "catalog-" + ++calls.catalog;
      return Response.json({ a: { first: { name }, second: { name } } });
    }
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: ++calls.models === 1 ? "first" : "second" }] });
    assert.equal(url.pathname, "/api/user/self");
    return Response.json({ data: { quota: 500000 * ++calls.balance } });
  };
  function start(key = "test-key") {
    return prepareRuntime({ catalogCacheHours: 1, providers: { a: { baseURL: "https://cache.example/v1",
      key: { key, balance_key: "wallet-" + key }, balance: "newapi", modelCacheHours: 1, balanceCacheMinutes: 60 } } },
    { requestHistoryFile: join(directory, "request-history", "requests.sqlite") });
  }
  let runtime = start();
  t.after(async () => {
    gate.resolve();
    globalThis.fetch = previous;
    await runtime.retire();
    await rm(directory, { recursive: true, force: true });
  });
  const query = async () => {
    const [models, usage] = await Promise.all([runtime.models("a", "key-1", signal()), runtime.usage("a", "key-1")]);
    const [id] = Object.keys(models);
    return [id, models[id].name, usage.windows[0].balance];
  };
  const initial = ["first", "catalog-1", 1];
  assert.deepEqual(await query(), initial);
  await runtime.retire();
  runtime = start();
  assert.equal((await runtime.overview())[0].usage.windows[0].balance, 1);
  assert.deepEqual(await query(), initial);
  assert.deepEqual(calls, { catalog: 1, models: 1, balance: 1 });
  await runtime.retire();
  t.mock.timers.tick(3600000);
  runtime = start();
  gate = Promise.withResolvers<void>();
  assert.deepEqual(await query(), initial);
  const models = runtime.previewModels("a", signal(), true, true);
  const balance = runtime.usage("a", "key-1", true);
  gate.resolve();
  await Promise.all([models, balance]);
  await runtime.retire();
  runtime = start();
  assert.deepEqual(await query(), ["second", "catalog-2", 2]);
  assert.deepEqual(calls, { catalog: 2, models: 2, balance: 2 });
  await runtime.retire();
  runtime = start("changed-key");
  assert.deepEqual((await runtime.overview())[0].usage.windows, []);
  assert.deepEqual(await query(), ["second", "catalog-2", 3]);
  assert.deepEqual(calls, { catalog: 2, models: 3, balance: 3 });
});

test("retirement waits for an accepted response body without admitting new work", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-"));
  const previous = globalThis.fetch;
  t.after(async () => { globalThis.fetch = previous; await rm(directory, { recursive: true, force: true }); });
  globalThis.fetch = async () => new Response("binary-image", { headers: { "content-type": "image/png" } });
  const runtime = prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "fake", models: ["m"], stateDir: directory } } });
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/images/generations", { method: "POST", body: "{}" }));
  let retired = false;
  const retirement = runtime.retire().then(() => { retired = true; });
  await Promise.resolve();
  assert.equal(retired, false);
  await assert.rejects(runtime.models("a", "key-1", signal()));
  assert.equal(await response.text(), "binary-image");
  await retirement;
  assert.equal(retired, true);
});
