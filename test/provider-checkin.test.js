import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin, { Provider02 } from "../autocompact.provider.js";
import { providerSettings } from "../lib/provider-config.js";
import { createProviderCheckin } from "../lib/provider-checkin.js";

const base = { id: "checkin", baseURL: "https://checkin.example/v1", key: "configured-key", models: { test: {} } };
const client = { client: { auth: { set: async () => {} } } };
const code = (source, timeoutMs) => ({ type: "code", source, ...(timeoutMs === undefined ? {} : { timeoutMs }) });

async function temporaryModule(t, content) {
  const dir = await mkdtemp(join(tmpdir(), "magpie-checkin-")), path = join(dir, "checkin.mjs");
  await writeFile(path, content);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path;
}

function mockFetch(t, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fn;
  t.after(() => { globalThis.fetch = original; });
}

test("checkin is disabled by default or false, including inherited opt-out", async () => {
  for (const checkin of [undefined, false]) {
    const hooks = await plugin(client, { global: { checkin: code('return { outcome: "claimed" };') }, providers: { checkin: { ...base, checkin } } });
    assert.equal(hooks.auth.checkin, undefined);
  }
  const hooks = await plugin(client, { providers: { checkin: base } });
  assert.equal(hooks.auth.checkin, undefined);
});

test("configuration rejects malformed checkin before registration without executing code", async () => {
  const invalid = [null, true, "return {}", 0, [], {}, { type: "other", source: "x" }, { type: "code" },
    { type: "module", source: " " }, { type: "code", source: 1 },
    ...["https://example.com/checkin.js", "http://example.com/checkin.js", "data:text/javascript,export default()=>{}", "file:///tmp/checkin.mjs", "node:fs"].map((source) => ({ type: "module", source })),
    ...[0, 99, -1, 100.5, "100", null, Infinity].map((timeoutMs) => code("return {};", timeoutMs))];
  for (const checkin of invalid) {
    assert.throws(() => providerSettings({ ...base, checkin }, base.id), /checkin/);
    await assert.rejects(plugin(client, { providers: { checkin: { ...base, checkin } } }), /checkin/);
  }
  for (const source of ["./checkin.mjs", "C:/trusted/checkin.js", "C:\\trusted\\checkin.js", "/trusted/checkin.mjs"])
    assert.doesNotThrow(() => providerSettings({ ...base, checkin: { type: "module", source } }, base.id));
  const hooks = await plugin(client, { providers: { checkin: { ...base, checkin: code("syntax deliberately invalid {") } } });
  assert.equal(typeof hooks.auth.checkin, "function", "syntax is compiled lazily");
  assert.equal((await hooks.auth.checkin()).outcome, "failed");
  assert.equal(providerSettings({ ...base, checkin: code("return {};") }, base.id).transportOptions.providers.checkin.checkin, undefined);
});

test("presets and independent credentials validate without executing code", async () => {
  for (const checkin of [{ type: "preset" }, { type: "preset", preset: "unknown", credential: "panel-jwt" },
    { type: "preset", preset: "xingchi" }, { type: "preset", preset: "xingchi", credential: " " },
    { ...code("return {};"), refreshToken: 1 }, { type: "preset", preset: "xingchi", credential: "" },
    { type: "preset", preset: "xingchi", refreshToken: "panel-refresh" },
    { ...code("return {};"), credential: {} }, { ...code("return {};"), credential: null }])
    assert.throws(() => providerSettings({ ...base, checkin }, base.id), /checkin/);
  for (const checkin of [{ type: "preset", preset: "xingchi", credential: "panel-refresh" },
    { type: "preset", preset: "omniai", credential: "panel-refresh" },
    { ...code("return {};"), credential: "" }, { type: "module", source: "./unused.mjs", credential: "panel-jwt" }])
    assert.doesNotThrow(() => providerSettings({ ...base, checkin }, base.id));
  const hooks = await plugin(client, { providers: { checkin: { ...base, checkin: { type: "preset", preset: "xingchi", credential: "panel-jwt" } } } });
  assert.equal(typeof hooks.auth.checkin, "function");
});

test("credential reaches custom code independently and is redacted including Bearer form", async () => {
  const result = await createProviderCheckin({ ...base, checkin: { ...code(`
    if (ctx.key !== "configured-key" || ctx.credential !== " Bearer secret-panel-jwt " || ctx.refreshToken !== "secret-refresh") throw new Error("wrong credential");
    return { outcome: "done", message: ctx.credential + " secret-panel-jwt " + ctx.refreshToken };
  `), credential: " Bearer secret-panel-jwt ", refreshToken: "secret-refresh" } })();
  assert.equal(result.outcome, "done");
  assert.doesNotMatch(result.message, /secret-panel-jwt|secret-refresh/);
  const options = { global: { checkin: { ...code('return { outcome: "done", message: ctx.id + ":" + ctx.credential.length };'), credential: "aaa" } },
    providers: { a: { ...base, id: "a" }, b: { ...base, id: "b", checkin: { credential: "bb" } } } };
  const a = await plugin(client, options), b = await Provider02(client, options);
  assert.equal((await a.auth.checkin()).message, "a:3");
  assert.equal((await b.auth.checkin()).message, "b:2");
});

test("inline code awaits fetch with configured credentials, never host saved auth", async (t) => {
  let requests = 0;
  mockFetch(t, async (req, init) => {
    requests++;
    assert.equal(req.url, "https://checkin.example/v1/daily");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.get("authorization"), "Bearer configured-key");
    assert.equal(req.headers.get("x-api-key"), null);
    assert.equal(req.headers.get("x-extra"), "custom-header");
    assert.equal(init.redirect, "error");
    assert.equal(init.protocol, "http1.1");
    assert.deepEqual(init.tls, { rejectUnauthorized: false });
    assert.equal(init.signal.aborted, false);
    return Response.json({ credit: 2.5 });
  });
  const hooks = await plugin(client, { providers: { checkin: { ...base, baseURL: [base.baseURL, "https://backup.example/v1"],
    key: [" configured-key ", "another-key", "configured-key"], http1Only: true, rejectUnauthorized: false,
    headers: { "x-extra": "custom-header", "x-api-key": "stale-key" }, checkin: code(`
      if (ctx.id !== "checkin" || ctx.key !== "configured-key" || ctx.keys.join(",") !== "configured-key,another-key") throw new Error("bad credentials");
      if (ctx.baseURL !== "https://checkin.example/v1" || ctx.baseURLs.length !== 2 || ctx.protocol !== "responses") throw new Error("bad base");
      if (ctx.provider.name !== "Host provider") throw new Error("bad provider");
      ctx.provider.name = "changed locally";
      const response = await ctx.fetch("daily", { method: "POST", headers: ctx.headers });
      return { outcome: "claimed", credit: (await response.json()).credit, streak: 3, message: "OK", extra: ctx.key };
    `) } } });
  assert.equal(requests, 0);
  const provider = { name: "Host provider" };
  assert.deepEqual(await hooks.auth.checkin(() => { throw new Error("Do not read saved account"); }, provider),
    { outcome: "claimed", credit: 2.5, streak: 3, message: "OK" });
  assert.equal(provider.name, "Host provider");
  assert.equal(requests, 1, "no automatic per-key replay or backup attempts");
});

test("fetch helper combines request cancellation and adds no implicit auth", async (t) => {
  mockFetch(t, async (req, init) => {
    assert.equal(req.url, "https://public.example/checkin");
    assert.equal(req.headers.get("authorization"), null);
    assert.equal(init.signal.aborted, true);
    return Response.json({});
  });
  const fn = createProviderCheckin({ ...base, checkin: code(`
    const abort = new AbortController(); abort.abort();
    await ctx.fetch(new Request("https://public.example/checkin", { signal: abort.signal }));
    return { outcome: "done" };
  `) });
  assert.deepEqual(await fn(), { outcome: "done" });
});

test("local modules load lazily, support relative paths, and reuse their function", async (t) => {
  const path = await temporaryModule(t, `let count = 0; export default async (ctx) => ({ outcome: "claimed", credit: ++count, message: ctx.id });`);
  const hooks = await plugin(client, { providers: { checkin: { ...base, checkin: { type: "module", source: path } } } });
  assert.deepEqual(await hooks.auth.checkin(), { outcome: "claimed", credit: 1, message: "checkin" });
  assert.deepEqual(await hooks.auth.checkin(), { outcome: "claimed", credit: 2, message: "checkin" });
  const relative = createProviderCheckin({ ...base, checkin: { type: "module", source: "./test/fixtures/checkin.mjs" } });
  assert.deepEqual(await relative(), { outcome: "done", message: "checkin" });
});

test("module and inline failures never expose paths, stacks, thrown text or bodies", async (t) => {
  const bad = await temporaryModule(t, 'throw new Error("configured-key private-module-error");');
  const noDefault = await temporaryModule(t, 'export const checkin = () => ({});');
  for (const checkin of [{ type: "module", source: bad }, { type: "module", source: noDefault },
    { type: "module", source: join(tmpdir(), "private-nonexistent-checkin.mjs") }, code('throw new Error("configured-key private-body");'), code("return {")]) {
    const result = await createProviderCheckin({ ...base, checkin })();
    assert.equal(result.outcome, "failed");
    assert.doesNotMatch(JSON.stringify(result), /configured-key|private-|Error:|\.mjs|SyntaxError/);
  }
});

test("all host outcomes are accepted; results are validated, filtered and redacted", async () => {
  for (const outcome of ["claimed", "done", "ineligible", "inactive", "captcha", "failed"])
    assert.deepEqual(await createProviderCheckin({ ...base, checkin: code(`return { outcome: ${JSON.stringify(outcome)} };`) })(), { outcome });
  for (const source of ['return undefined;', 'return null;', 'return "claimed";', 'return {};', 'return { outcome: "unknown", message: ctx.key };']) {
    const result = await createProviderCheckin({ ...base, checkin: code(source) })();
    assert.equal(result.outcome, "failed"); assert.doesNotMatch(result.message, /configured-key/);
  }
  const result = await createProviderCheckin({ ...base, headers: { cookie: "private-cookie" }, checkin: code(`
    return { outcome: "done", message: ctx.key + " private-cookie", credit: NaN, streak: -1, until: "2027-01-01T00:00:00Z", token: ctx.key };
  `) })();
  assert.deepEqual(result, { outcome: "done", message: "[REDACTED] [REDACTED]", until: "2027-01-01T00:00:00.000Z" });
});

test("checkin deadlines cover noncooperative async code and abort helper fetch", async (t) => {
  const stalled = createProviderCheckin({ ...base, checkin: code("await new Promise(() => {});", 100) });
  assert.match((await stalled()).message, /超时/);
  let requestSignal;
  mockFetch(t, async (_, init) => {
    requestSignal = init.signal;
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("private-body")), { once: true }));
  });
  const fetching = createProviderCheckin({ ...base, checkin: code('await ctx.fetch("daily"); return { outcome: "claimed" };', 100) });
  const result = await fetching();
  assert.equal(result.outcome, "failed"); assert.match(result.message, /超时/);
  assert.equal(requestSignal.aborted, true);
});

test("concurrent host calls share one execution; later calls run again", async () => {
  const fn = createProviderCheckin({ ...base, checkin: code('await new Promise(resolve => setTimeout(resolve, 10)); return { outcome: "claimed" };') });
  const a = fn(), b = fn();
  assert.equal(a, b);
  assert.deepEqual(await a, { outcome: "claimed" });
  const c = fn(); assert.notEqual(c, a); await c;
});

test("templates and provider slots isolate scripts, credentials and mutable context", async () => {
  const script = code('ctx.keys.push("mutated"); return { outcome: "done", message: ctx.id + ":" + ctx.keys.length };');
  const options = { global: { checkin: script }, providers: { a: { ...base, id: "a" }, b: { ...base, id: "b", key: "b-secret" } } };
  const a = await plugin(client, options), b = await Provider02(client, options);
  assert.deepEqual(await a.auth.checkin(), { outcome: "done", message: "a:2" });
  assert.deepEqual(await b.auth.checkin(), { outcome: "done", message: "b:2" });
  assert.deepEqual(await a.auth.checkin(), { outcome: "done", message: "a:2" });
});
