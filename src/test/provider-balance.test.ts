import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import plugin, { Provider02, Provider03 } from "./runtime-fixture.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";
import { providerUsage } from "../lib/provider-balance.ts";
import { providerAccounts, providerBalanceCredentials, providerSettings } from "../lib/provider-config.ts";
import { createUpstreamFallback, type UpstreamFetch } from "../lib/upstream-fallback.ts";

const base = { id: "billing", baseURL: "https://billing.example/v1", key: "configured-key", models: { test: {} } };
const client = { client: { auth: { set: async () => {} } } };

function mockFetch(t: TestContext, implementation: UpstreamFetch) {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  t.after(() => { globalThis.fetch = original; });
}

const windowFor = (balance: number) => ({ windows: [{ name: "余额", balance, aside: true }] });
const authFor = (keyId: string) => async () => ({ type: "api", key: `advanced-provider:billing:${keyId}` });


test("custom balance queries isolate explicit credentials and aggregate finite results", async t => {
  const requests: string[] = [];
  mockFetch(t, async (url, init) => {
    requests.push(String(url));
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer wallet");
    return Response.json({ amount: 12.5 });
  });
  const balance = { type: "code" as const, source: [
    'if (ctx.key === "bad-token") throw new Error(ctx.key);',
    'if (ctx.key === "invalid-token") return Infinity;',
    'return (await (await ctx.fetch("wallet/" + ctx.userId)).json()).amount;',
  ].join("\n") };
  const wallet = JSON.stringify({ key: "wallet", user_id: 7 });
  const key = { keys: ["unbound", { key: "a", balance_key: wallet }, { key: "b", balance_key: wallet },
    { key: "c", balance_key: "bad-token" }, { key: "d", balance_key: "invalid-token" }] };
  const result = await providerUsage({ ...base, key, balance });
  assert.deepEqual(requests, ["https://billing.example/v1/wallet/7"]);
  assert.equal(result.windows[0].balance, 12.5);
  assert.match(result.error!, /1\/3/);
  assert.doesNotMatch(JSON.stringify(result), /bad-token|invalid-token/);
  assert.deepEqual(await providerUsage({ ...base, balance }), { windows: [] });
});

test("uploaded balance modules work through native usage", async () => {
  const hooks = await plugin(client, { providers: { billing: { ...base, key: { key: "api", balance_key: "wallet" },
    balance: { type: "upload", source: 'export default async ctx => ctx.key === "wallet" ? 0 : -1;' },
  } } });
  assert.deepEqual(await hooks.auth.usage(authFor("key-1")), { ...windowFor(0), results: [{ id: "key-1", balance: 0 }] });
});

test("native usage is lazy and sums every normalized key with its own Bearer credentials", async (t) => {
  let requests = 0;
  const credentials = [];
  mockFetch(t, async (url, init) => {
    requests++;
    assert.equal(url.origin, "https://billing.example");
    const credential = init.headers.get("authorization");
    assert.ok(["Bearer configured-key", "Bearer second-key"].includes(credential));
    credentials.push(credential);
    assert.equal(init.headers.get("x-api-key"), null);
    assert.equal(init.headers.get("api-key"), null);
    assert.equal(init.headers.get("x-custom"), "billing-header");
    assert.equal(init.redirect, "error");
    assert.equal(init.protocol, "http1.1");
    assert.deepEqual(init.tls, { rejectUnauthorized: false });
    assert.ok(init.signal instanceof AbortSignal);
    if (url.pathname.endsWith("subscription")) return Response.json({ hard_limit_usd: credential === "Bearer configured-key" ? "20.50" : 10 });
    assert.equal(url.pathname, "/v1/dashboard/billing/usage");
    assert.equal(url.searchParams.get("start_date"), "1970-01-01");
    assert.match(url.searchParams.get("end_date"), /^\d{4}-\d{2}-\d{2}$/);
    return Response.json({ total_usage: "123.5" });
  });
  const config = { ...base, protocol: "anthropic", baseURL: [base.baseURL, "https://other.example/v1"],
    key: { id: "pool", name: "Billing pool", keys: [{ key: ` ${base.key} `, cred: "cred-a", balance_key: base.key }, { key: "second-key", balance_key: "second-key" }, { key: base.key, balance_key: base.key }, { key: " second-key ", cred: "cred-b", balance_key: "second-key" }] }, http1Only: true, rejectUnauthorized: false,
    headers: { "x-custom": "billing-header", authorization: "Bearer stale-header", "x-api-key": "stale-header", "api-key": "stale-header" } };
  const hooks = await plugin(client, { providers: { billing: config } });
  assert.equal(requests, 0, "registration must not fetch balance");
  assert.deepEqual((await hooks.auth.usage(authFor("pool"))).windows, windowFor(28.03).windows);
  assert.equal(requests, 4);
  assert.deepEqual(credentials.sort(), ["Bearer configured-key", "Bearer configured-key", "Bearer second-key", "Bearer second-key"]);
});


test("separate API key accounts receive isolated balance windows", async (t) => {
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization");
    if (url.pathname.endsWith("subscription")) return Response.json({ hard_limit_usd: key === "Bearer account-a" ? 10 : 20 });
    return Response.json({ total_usage: key === "Bearer account-a" ? 200 : 500 });
  });
  const options = { providers: { billing: { baseURL: "https://billing.example/v1", models: ["test"], key: [
    { key: "account-a", balance_key: "account-a" }, { key: "account-b", balance_key: "account-b" },
  ] } } };
  const hooks = await plugin(client, options);
  assert.equal(hooks.auth.provider, "billing");
  assert.deepEqual((await hooks.auth.usage(authFor("key-1"))).windows, windowFor(8).windows);
  assert.deepEqual((await hooks.auth.usage(authFor("key-2"))).windows, windowFor(15).windows);
});

test("balance modes accept legacy booleans and return empty usage when disabled", async (t) => {
  let requests = 0;
  mockFetch(t, () => { requests++; throw new Error("Disabled balance must not fetch"); });
  for (const balance of [false, "none"]) {
    const hooks = await plugin(client, { providers: { billing: { ...base, balance } } });
    assert.deepEqual(await hooks.auth.usage(), { windows: [] });
    assert.deepEqual(await providerUsage({ ...base, balance }), { windows: [] });
  }
  assert.equal(requests, 0);
  for (const balance of [null, "true", "false", "", "OpenAI", 0, {}, []]) assert.throws(() => providerSettings({ ...base, balance }, base.id), /balance/);
  for (const balance_key of ["", "  ", 1, {}, []]) assert.throws(() => providerSettings({ ...base, balance_key }, base.id), /balance_key/);
  for (const balance of [undefined, true, false, "openai", "sub2api", "deepseek", "newapi", "none"]) assert.doesNotThrow(() => providerSettings({ ...base, balance }, base.id));
});

test("DeepSeek queries user/balance with Bearer auth and keeps currencies separate", async t => {
  const requests: unknown[] = [];
  mockFetch(t, async (url, init) => {
    requests.push([String(url), init?.method ?? "GET", new Headers(init?.headers).get("authorization"), init?.redirect]);
    return Response.json({ is_available: true, balance_infos: [
      { currency: "CNY", total_balance: "110.25", granted_balance: "10.25", topped_up_balance: "100.00" },
      { currency: "USD", total_balance: "20.00" },
    ] });
  });
  const result = await providerUsage({ ...base, balance: { type: "preset", preset: "deepseek" },
    baseURL: ["https://billing.example/proxy/v1", "https://backup.example"], key: { key: base.key, balance_key: "wallet" } });
  assert.deepEqual(result.windows, windowFor(20).windows);
  assert.deepEqual(requests, [["https://billing.example/proxy/user/balance", "GET", "Bearer wallet", "error"]]);
});

test("DeepSeek preserves zero when unavailable and rejects malformed totals", async t => {
  let balance_infos: unknown = [{ currency: "USD", total_balance: "0.00" }];
  mockFetch(t, async (url, init) => {
    assert.equal(String(url), "https://billing.example/user/balance");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${base.key}`);
    return Response.json({ is_available: false, balance_infos });
  });
  const config = { ...base, balance: "deepseek" };
  assert.deepEqual((await providerUsage(config)).windows, windowFor(0).windows);
  for (balance_infos of [[], [{ currency: "CNY", total_balance: "110.25" }]]) {
    const result = await providerUsage(config);
    assert.deepEqual(result.windows, []);
    assert.match(result.error!, /未返回 USD 余额/);
  }
  balance_infos = [{ currency: "USD", total_balance: "NaN" }];
  assert.match((await providerUsage(config)).error!, /total_balance/);
});

test("Sub2API mode lazily queries only usage on the first API base with each normalized key", async (t) => {
  const requests = [];
  mockFetch(t, async (url, init) => {
    requests.push(url.href);
    assert.equal(url.href, "https://billing.example/proxy/v1/usage");
    assert.equal(init.redirect, "error");
    assert.equal(init.protocol, "http1.1");
    assert.deepEqual(init.tls, { rejectUnauthorized: false });
    assert.equal(init.headers.get("x-api-key"), null);
    assert.equal(init.headers.get("api-key"), null);
    assert.equal(init.headers.get("x-custom"), "retained");
    return Response.json({ isValid: true, remaining: init.headers.get("authorization") === "Bearer configured-key" ? "12.25" : 4 });
  });
  const config = { ...base, balance: "sub2api", protocol: "anthropic", http1Only: true, rejectUnauthorized: false,
    baseURL: ["https://billing.example/proxy/v1", "https://backup.example/v1"], key: { id: "pool", keys: [{ key: base.key, balance_key: base.key }, { key: "second-key", balance_key: "second-key" }, { key: ` ${base.key} `, balance_key: base.key }] },
    headers: { "x-custom": "retained", "x-api-key": "stale", "api-key": "stale" } };
  const hooks = await plugin(client, { providers: { billing: config } });
  assert.equal(requests.length, 0);
  assert.deepEqual((await hooks.auth.usage()).windows, windowFor(16.25).windows);
  assert.equal(requests.length, 2);
});

test("NewAPI native usage reads system balance tokens without exposing inference credentials", async (t) => {
  const calls: [string | null, string | null][] = [];
  mockFetch(t, async (url, init) => {
    const token = init.headers.get("authorization");
    calls.push([url.href, token]);
    assert.equal(url.href, "https://billing.example/proxy/api/user/self");
    assert.ok(["system-a", "system-b"].includes(token));
    assert.equal(init.headers.get("new-api-user"), token === "system-a" ? "42" : "73");
    assert.equal(init.headers.get("accept"), "application/json");
    assert.equal(init.headers.get("x-api-key"), null);
    assert.equal(init.headers.get("api-key"), null);
    assert.equal(init.headers.get("originator"), null);
    assert.equal(init.headers.get("x-custom"), "kept");
    assert.equal(init.redirect, "error");
    assert.equal(init.protocol, "http1.1");
    assert.deepEqual(init.tls, { rejectUnauthorized: false });
    return Response.json({ success: true, data: { quota: token === "system-a" ? "625000" : 1000000, used_quota: 9000000 } });
  });
  const config = { ...base, balance: "newapi", protocol: "anthropic", http1Only: true, rejectUnauthorized: false,
    baseURL: ["https://billing.example/proxy/v1", "https://backup.example/v1"],
    key: { id: "pool", keys: [{ key: "model-a", balance_key: JSON.stringify({ key: " system-a ", user_id: 42 }) }, "model-without-token",
      { key: "model-b", balance_key: JSON.stringify({ key: "system-b", user_id: "73" }) }, { key: "model-c", balance_key: JSON.stringify({ key: "system-a", user_id: "042" }) }] as const },
    headers: { "New-Api-User": "stale-user", "x-custom": "kept", Authorization: "stale", "x-api-key": "stale", "api-key": "stale" } };
  const hooks = await plugin(client, { providers: { billing: config } });
  assert.equal(calls.length, 0);
  assert.deepEqual((await hooks.auth.usage()).windows, windowFor(3.25).windows);
  assert.equal(calls.length, 2);
  assert.equal(config.key.keys[0].key, "model-a");
});

test("NewAPI isolates API key alias account identities and preserves JSON strings at registration", async (t) => {
  const calls: [string | null, string | null][] = [];
  mockFetch(t, async (url, init) => {
    calls.push([init.headers.get("authorization"), init.headers.get("new-api-user")]);
    assert.equal(url.pathname, "/api/user/self");
    return Response.json({ data: { quota: init.headers.get("new-api-user") === "42" ? 500000 : 1000000 } });
  });
  const { key: _key, ...config } = base;
  const apiKey = [{ key: "model-a", cred: "checkin-a", balance_key: JSON.stringify({ key: "shared-token", user_id: 42 }) },
    { key: "model-b", cred: "checkin-b", balance_key: JSON.stringify({ key: "shared-token", user_id: "073" }) }];
  const options = { providers: { billing: { ...config, balance: "newapi", apiKey } } };
  const first = await plugin(client, options);
  assert.deepEqual((await first.auth.usage(authFor("key-1"))).windows, windowFor(1).windows);
  assert.deepEqual((await first.auth.usage(authFor("key-2"))).windows, windowFor(2).windows);
  assert.deepEqual(calls, [["shared-token", "42"], ["shared-token", "73"]]);
  const accounts = providerAccounts(options.providers.billing, base.id);
  assert.deepEqual(accounts.map(({ config: account }) => account.accountBalanceKey), apiKey.map(({ balance_key }) => balance_key));
  assert.deepEqual(accounts.map(({ config: account }) => account.cred), ["checkin-a", "checkin-b"]);
  for (const [index, { config: account }] of accounts.entries()) {
    assert.equal(Object.hasOwn(account, "balance_key"), false);
    assert.doesNotThrow(() => providerSettings(account, account.id));
    const router = createUpstreamFallback(account, account.id);
    await router.fetch(`${base.baseURL}/responses`, {}, async (_url, init) => {
      assert.equal(init.headers.get("authorization"), `Bearer model-${index === 0 ? "a" : "b"}`);
      assert.equal(init.headers.get("new-api-user"), null);
      assert.equal(init.headers.get("x-api-key"), null);
      return new Response("ok");
    });
  }
});

test("balance JSON strings normalize and deduplicate by token and canonical user ID", () => {
  const values = [" shared-token ", JSON.stringify({ key: "shared-token" }),
    JSON.stringify({ key: " shared-token ", user_id: 42 }), JSON.stringify({ key: "shared-token", user_id: " 0042 " }),
    JSON.stringify({ key: "shared-token", user_id: "73" }), JSON.stringify({ key: "other-token", user_id: Number.MAX_SAFE_INTEGER })];
  const config = { ...base, balance: "newapi", key: { keys: values.map((balance_key, index) => ({ key: `model-${index}`, balance_key })) } };
  const expected = [{ key: "shared-token" }, { key: "shared-token", user_id: "42" }, { key: "shared-token", user_id: "73" },
    { key: "other-token", user_id: String(Number.MAX_SAFE_INTEGER) }];
  assert.deepEqual(providerBalanceCredentials(config, base.id), expected);
  const [account] = providerAccounts(config, base.id);
  assert.deepEqual(providerBalanceCredentials(account.config, account.config.id), expected);
  assert.deepEqual(account.config.credentialBindings.map(({ balance_key }) => balance_key), values);
  assert.equal(config.key.keys[0].balance_key, " shared-token ", "normalization must not mutate source options");
});

test("balance JSON strings reject invalid IDs and malformed values at every account scope", () => {
  const invalidIDs = [null, false, true, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1,
    "", " ", "0", "000", "-1", "+1", "1.0", "1e2", "42abc", "9007199254740992", {}, []];
  const invalidValues = [null, 1, false, {}, { key: "token" }, [], ["token"],
    "{", " {broken-json", '{"key":"token",}', '{"key":"token"}[]', "{}", '{"key":null}', '{"key":1}', '{"key":" "}',
    '{"key":"token","user_id":1e309}', ...invalidIDs.map((user_id) => JSON.stringify({ key: "system-token", user_id }))];
  for (const balance_key of invalidValues) {
    for (const key of [{ key: "model", balance_key }, { keys: ["model"], balance_key }, { keys: [{ key: "model", balance_key }] }]) {
      const config = { ...base, key };
      assert.throws(() => providerAccounts(config, base.id), /balance_key/);
      assert.throws(() => providerSettings(config, base.id), /balance_key/);
      assert.throws(() => providerBalanceCredentials(config, base.id), /balance_key/);
    }
  }
  for (const key of [{ key: "model", balance_key: "" }, { keys: ["model"], balance_key: " " }, { keys: [{ key: "model", balance_key: "" }] }]) {
    assert.doesNotThrow(() => providerAccounts({ ...base, key }, base.id));
    assert.doesNotThrow(() => providerSettings({ ...base, key }, base.id));
    assert.deepEqual(providerBalanceCredentials({ ...base, key }, base.id), [{ key: "model" }]);
    assert.deepEqual(providerBalanceCredentials({ ...base, balance: "newapi", key }, base.id), []);
  }
  for (const user_id of [1, " 0001 ", Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)]) {
    const config = { ...base, key: { key: "model", balance_key: JSON.stringify({ key: "token", user_id }) } };
    assert.deepEqual(providerBalanceCredentials(config, base.id), [{ key: "token", user_id: String(Number(user_id)) }]);
  }
});

test("provider, global and template balance keys are rejected even with account credentials", async () => {
  const account = { key: "model", balance_key: JSON.stringify({ key: "account-token", user_id: 42 }) };
  const legacy = { ...base, key: account, balance_key: "provider-token" };
  assert.throws(() => providerSettings(legacy, base.id), /balance_key.*迁移.*API key/);
  assert.throws(() => providerAccounts(legacy, base.id), /balance_key.*迁移.*API key/);
  for (const options of [
    { providers: { billing: legacy } },
    { defaultTemplate: { balance_key: "global-token" }, providers: { billing: { ...base, key: account } } },
    { templates: { legacy: { balance_key: "template-token" } }, providers: { billing: { ...base, key: account, templates: ["legacy"] } } },
  ]) await assert.rejects(plugin(client, options), /balance_key.*API key/);
});

test("account and pool balance strings override bindings without inheriting other account identities", () => {
  const config = { ...base, balance: "newapi", key: [
    { key: "model-a", balance_key: JSON.stringify({ key: "account-token", user_id: 73 }) },
    { key: "model-b" },
    { id: "pool", balance_key: JSON.stringify({ key: "pool-token", user_id: 84 }), keys: [
      { key: "model-c", balance_key: JSON.stringify({ key: "ignored-bound-token", user_id: 99 }) },
    ] },
    { id: "bindings", keys: [{ key: "model-d", balance_key: JSON.stringify({ key: "bound-token", user_id: 99 }) },
      { key: "model-e", balance_key: "legacy-bound-token" }, "model-without-token"] },
  ] };
  const expected = [{ key: "account-token", user_id: "73" }, { key: "pool-token", user_id: "84" },
    { key: "bound-token", user_id: "99" }, { key: "legacy-bound-token" }];
  assert.deepEqual(providerBalanceCredentials(config, base.id), expected);
  const accounts = providerAccounts(config, base.id);
  assert.deepEqual(accounts.map(({ config: account }) => providerBalanceCredentials(account, account.id)), [
    [expected[0]], [], [expected[1]], expected.slice(2),
  ]);
  assert.equal(accounts[2].config.accountBalanceKey, config.key[2].balance_key);
});

test("NewAPI pool account balance strings override binding identities in native hooks", async (t) => {
  const calls: [string | null, string | null][] = [];
  mockFetch(t, async (_url, init) => {
    calls.push([init.headers.get("authorization"), init.headers.get("new-api-user")]);
    return Response.json({ data: { quota: 500000 } });
  });
  const options = { providers: { billing: { ...base, balance: "newapi", key: [
    { id: "pool-a", balance_key: JSON.stringify({ key: "shared-token", user_id: 42 }), keys: [
      { key: "model-a", cred: "checkin-a", balance_key: JSON.stringify({ key: "ignored-token", user_id: 99 }) }, "model-b",
    ] },
    { id: "pool-b", balance_key: JSON.stringify({ key: "shared-token", user_id: 73 }), keys: ["model-c"] },
  ] } } };
  const first = await plugin(client, options);
  assert.deepEqual((await first.auth.usage(authFor("pool-a"))).windows, windowFor(1).windows);
  assert.deepEqual((await first.auth.usage(authFor("pool-b"))).windows, windowFor(1).windows);
  assert.deepEqual(calls, [["shared-token", "42"], ["shared-token", "73"]]);
});

test("NewAPI keeps same-token pool identities isolated and deletes shared headers for unbound identities", async (t) => {
  const calls: [string | null, string | null][] = [];
  mockFetch(t, async (url, init) => {
    assert.equal(url.pathname, "/api/user/self");
    calls.push([init.headers.get("authorization"), init.headers.get("new-api-user")]);
    return Response.json({ data: { quota: 500000 } });
  });
  const values = [" shared-token ", JSON.stringify({ key: "shared-token" }), JSON.stringify({ key: "shared-token", user_id: 42 }),
    JSON.stringify({ key: "shared-token", user_id: "042" }), JSON.stringify({ key: "shared-token", user_id: 73 })];
  const config = { ...base, balance: "newapi", headers: { "nEw-ApI-uSeR": "inherited-user" },
    key: { keys: values.map((balance_key, index) => ({ key: `model-${index}`, balance_key })) } };
  const hooks = await plugin(client, { providers: { billing: config } });
  assert.deepEqual((await hooks.auth.usage()).windows, windowFor(3).windows);
  assert.deepEqual(calls, [["shared-token", null], ["shared-token", "42"], ["shared-token", "73"]]);
  assert.equal(config.headers["nEw-ApI-uSeR"], "inherited-user");
});

test("NewAPI never substitutes model keys for missing balance_key", async (t) => {
  let calls = 0;
  mockFetch(t, () => { calls++; throw new Error("Model credentials must not reach site APIs"); });
  for (const key of ["model-key", { key: "model-key" }, { key: "model-key", balance_key: "" }, { keys: ["model-a", "model-b"] },
    { keys: ["model-a", { key: "model-b", balance_key: " " }], balance_key: "" }]) {
    const config = { ...base, balance: "newapi", key, headers: { "New-Api-User": "42" } };
    const hooks = await plugin(client, { providers: { billing: config } });
    assert.deepEqual(await hooks.auth.usage(), { windows: [] });
    assert.deepEqual(await providerUsage(config), { windows: [] });
  }
  assert.equal(calls, 0);
});

test("NewAPI preserves site deployment paths and converts only finite account quota", async (t) => {
  let body: unknown, expectedPath: string;
  mockFetch(t, async (url, init) => {
    assert.equal(url.pathname, expectedPath);
    assert.equal(init.headers.get("authorization"), "system-token");
    assert.equal(init.headers.get("new-api-user"), null, "legacy tokens remain usable on sites that do not require an ID");
    return Response.json(body);
  });
  for (const [baseURL, path] of [["https://billing.example/v1", "/api/user/self"], ["https://billing.example/", "/api/user/self"],
    ["https://billing.example/proxy/v1/", "/proxy/api/user/self"], ["https://billing.example/proxy", "/proxy/api/user/self"]]) {
    expectedPath = path;
    for (const quota of [0, "0", 625000, "625000", -500000]) {
      body = { success: true, data: { quota, used_quota: 0 } };
      assert.deepEqual((await providerUsage({ ...base, baseURL, balance: "newapi", key: { key: base.key, balance_key: "system-token" } })).windows, windowFor(Number(quota) / 500000).windows);
    }
  }
  for (body of [null, {}, { quota: 500000 }, { data: { used_quota: 500000 } }, { data: { remain_quota: 500000 } },
    { error: "private-token", data: { quota: 500000 } }, { success: false, message: "private-token", data: { quota: 500000 } },
    ...[null, "", " ", "NaN", "Infinity", true, {}, []].map((quota) => ({ data: { quota } }))]) {
    const result = await providerUsage({ ...base, baseURL: "https://billing.example/proxy", balance: "newapi", key: { key: base.key, balance_key: "system-token" } });
    assert.deepEqual(result.windows, []);
    assert.doesNotMatch(JSON.stringify(result), /system-token/);
    assert.ok(result.results[0].error.message);
    assert.doesNotMatch(JSON.stringify(result), /system-token/);
  }
});

test("NewAPI HTTP, WAF and network errors yield partial balances without login or billing probes", async (t) => {
  let mode: string, calls: number;
  mockFetch(t, async (url, init) => {
    calls++;
    assert.equal(url.pathname, "/api/user/self");
    if (init.headers.get("authorization") === "good-token") return Response.json({ data: { quota: 0 } });
    if (mode === "http") return new Response("private-token", { status: 401 });
    if (mode === "waf") return new Response("<!doctype html><html>private-token</html>");
    throw new Error("private-token");
  });
  for (mode of ["http", "waf", "network"]) {
    calls = 0;
    const partial = await providerUsage({ ...base, balance: "newapi", key: { keys: [
      { key: "model-a", balance_key: "good-token" }, { key: "model-b", balance_key: "private-token" },
    ] } });
    assert.deepEqual(partial.windows, [{ name: "余额（部分）", balance: 0, aside: true }]);
    assert.ok(partial.results[1].error.message);
    assert.doesNotMatch(partial.results[1].error.message, /private-token/);
    if (mode === "waf") assert.match(partial.results[1].error.responseContent, /redacted/);
    assert.doesNotMatch(partial.results[1].error.responseContent ?? "", /private-token/);
    assert.equal(calls, 2);
    const result = await providerUsage({ ...base, balance: "newapi", key: { key: base.key, balance_key: "private-token" } });
    assert.deepEqual(result.windows, []);
    assert.doesNotMatch(JSON.stringify(result), /private-token/);
    if (mode === "waf") assert.match(result.results[0].error.responseContent, /redacted/);
  }
});

test("NewAPI user ID rejections guide bound configuration without exposing upstream messages", async (t) => {
  let message: string, calls = 0;
  mockFetch(t, async (url, init) => {
    calls++;
    assert.equal(url.pathname, "/api/user/self");
    if (init.headers.get("new-api-user") === "42" || init.headers.get("authorization") === "good-token") {
      return Response.json({ data: { quota: 625000 } });
    }
    return Response.json({ success: false, message }, { status: 401 });
  });
  const config = { ...base, balance: "newapi", key: { key: base.key, balance_key: "system-token" } };
  for (message of ["无权进行此操作，未提供 New-Api-User", "无权进行此操作，New-Api-User 格式错误", "无权进行此操作，New-Api-User 与登录用户不匹配"]) {
    calls = 0;
    const rejection = await providerUsage(config);
    assert.deepEqual(rejection.windows, []);
    assert.match(rejection.results[0].error.message, /user_id/);
    assert.equal(calls, 1, "do not guess user IDs or probe other endpoints");
  }
  message = "private-token New-Api-User private-account";
  const result = await providerUsage(config);
  assert.deepEqual(result.windows, []);
  assert.match(result.error, /private-token/);
  assert.doesNotMatch(JSON.stringify(result), /system-token/);
  message = "无权进行此操作，未提供 New-Api-User";
  const partial = await providerUsage({ ...config, key: { keys: [
    { key: "model-a", balance_key: "system-token" }, { key: "model-b", balance_key: "good-token" },
  ] } });
  assert.deepEqual(partial.windows, [{ name: "余额（部分）", balance: 1.25, aside: true }]);
  assert.match(partial.results[0].error.message, /user_id/);
  const stale = await plugin(client, { providers: { billing: { ...config, headers: { "New-Api-User": "42" } } } });
  assert.match((await stale.auth.usage()).error, /API key 的 balance_key JSON 字符串中的 user_id/);
  const configured = await plugin(client, { providers: { billing: { ...config,
    key: { key: base.key, balance_key: JSON.stringify({ key: "system-token", user_id: 42 }) }, headers: { "New-Api-User": "wrong-user" } } } });
  assert.deepEqual((await configured.auth.usage()).windows, windowFor(1.25).windows);
});

test("NewAPI token workers share the deadline and preserve completed balances", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 60000); return originalTimeout(20); });
  const signals = new Set(), tokens = new Set();
  let active = 0, maximum = 0;
  mockFetch(t, async (url, init) => {
    signals.add(init.signal);
    const token = init.headers.get("authorization");
    tokens.add(token);
    if (token === "fast-token") return Response.json({ data: { quota: 500000 } });
    active++; maximum = Math.max(maximum, active);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Deadline did not cancel request")), 2000);
      init.signal.addEventListener("abort", () => { clearTimeout(timer); active--; reject(init.signal.reason); }, { once: true });
    });
  });
  const balanceTokens = ["fast-token", ...Array.from({ length: 8 }, (_, i) => `stalled-${i}`)];
  const result = await providerUsage({ ...base, balance: "newapi", key: { keys: balanceTokens.map((balance_key, index) => ({ key: `model-${index}`, balance_key })) } });
  assert.deepEqual(result.windows, [{ name: "余额（部分）", balance: 1, aside: true }]);
  assert.equal(result.error, "余额查询部分成功（1/9）");
  assert.equal(result.results[0].balance, 1);
  assert.ok(result.results.slice(1).every(({ error }) => /aborted|timeout/i.test(error?.message ?? "")));
  assert.equal(signals.size, 1);
  assert.equal(maximum, 4);
  assert.equal(active, 0);
  assert.equal(tokens.size, 5);
});

 test("balance failures expose upstream messages without exposing credentials", async (t) => {
  mockFetch(t, async () => Response.json({ error: { message: "subscription expired" } }, { status: 403 }));
  const result = await providerUsage({ ...base, balance: "sub2api", key: { key: base.key, balance_key: "secret-token" } });
  assert.deepEqual(result.windows, []);
  assert.equal(result.results[0].id, "key-1");
  assert.equal(result.results[0].error.message, "subscription expired");
  assert.equal(result.results[0].error.responseContent, "{\"error\":{\"message\":\"subscription expired\"}}");
  assert.doesNotMatch(JSON.stringify(result), /secret-token/);
});

 test("explicit OpenAI mode preserves the billing calculation", async (t) => {
  mockFetch(t, async (url) => {
    assert.match(url.pathname, /^\/v1\/dashboard\/billing\/(subscription|usage)$/);
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 20 } : { total_usage: 125 });
  });
  assert.deepEqual((await providerUsage({ ...base, balance: "openai" })).windows, windowFor(18.75).windows);
});

test("balance_key takes precedence for balance queries without changing inference keys", async (t) => {
  const credentials = [];
  mockFetch(t, async (url, init) => {
    credentials.push(init.headers.get("authorization"));
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  });
  const config = { ...base, key: { key: base.key, balance_key: "balance-only-key" } };
  assert.deepEqual((await providerUsage(config)).windows, windowFor(9).windows);
  assert.deepEqual(credentials, ["Bearer balance-only-key", "Bearer balance-only-key"]);
  assert.deepEqual(config.key, { key: "configured-key", balance_key: "balance-only-key" }, "balance queries must not mutate inference credentials");
});

test("OpenAI and Sub2API read JSON credential keys without applying their user IDs", async (t) => {
  const calls: [string | null, string | null][] = [];
  mockFetch(t, async (url, init) => {
    calls.push([url.pathname, init.headers.get("authorization")]);
    assert.equal(init.headers.get("new-api-user"), null);
    return Response.json(url.pathname.endsWith("usage") && !url.pathname.includes("billing") ? { remaining: 9 }
      : url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  });
  for (const balance of ["openai", "sub2api"]) {
    assert.deepEqual((await providerUsage({ ...base, balance, key: { key: base.key, balance_key: JSON.stringify({ key: " balance-only-key ", user_id: 42 }) } })).windows, windowFor(9).windows);
  }
  assert.deepEqual(calls, [["/v1/dashboard/billing/subscription", "Bearer balance-only-key"],
    ["/v1/dashboard/billing/usage", "Bearer balance-only-key"], ["/v1/usage", "Bearer balance-only-key"]]);
});

test("OpenAI and Sub2API fall back to API keys when balance_key is absent or blank", async (t) => {
  const credentials = [];
  mockFetch(t, async (url, init) => {
    credentials.push([url.pathname, init.headers.get("authorization")]);
    if (url.pathname.endsWith("subscription")) return Response.json({ hard_limit_usd: 10 });
    if (url.pathname.includes("billing")) return Response.json({ total_usage: 0 });
    return Response.json({ remaining: 5 });
  });
  const config = { ...base, key: [
    { key: "plain" },
    { key: "blank", balance_key: "  " },
    { keys: ["pool-a", { key: "pool-b", balance_key: "pool-override" }, { key: "pool-c", balance_key: "" }] },
    { keys: ["all-a", "all-b"], balance_key: "pool-level" },
    { keys: ["empty-pool-a", "empty-pool-b"], balance_key: " " },
  ] };
  assert.deepEqual(providerBalanceCredentials(config, base.id), [
    { key: "plain" }, { key: "blank" }, { key: "pool-a" }, { key: "pool-override" }, { key: "pool-c" },
    { key: "pool-level" }, { key: "empty-pool-a" }, { key: "empty-pool-b" },
  ]);
  assert.deepEqual((await providerUsage({ ...base, key: ["plain-a", "plain-b"] })).windows, windowFor(20).windows);
  assert.deepEqual((await providerUsage({ ...base, balance: "sub2api", key: ["plain-a", "plain-b"] })).windows, windowFor(10).windows);
  assert.deepEqual(credentials.map(([path, key]) => `${path} ${key}`).sort(), [
    "/v1/dashboard/billing/subscription Bearer plain-a", "/v1/dashboard/billing/subscription Bearer plain-b",
    "/v1/dashboard/billing/usage Bearer plain-a", "/v1/dashboard/billing/usage Bearer plain-b",
    "/v1/usage Bearer plain-a", "/v1/usage Bearer plain-b",
  ].sort());
});

test("Sub2API uses remaining without cent conversion and rejects missing, invalid or unlimited amounts", async (t) => {
  let body: unknown;
  mockFetch(t, async () => Response.json(body));
  for (const remaining of [0, "0", 12.5, "12.5", -2]) {
    body = { isValid: true, remaining };
    assert.deepEqual((await providerUsage({ ...base, balance: "sub2api" })).windows, windowFor(Number(remaining)).windows);
  }
  for (body of [null, {}, { balance: 50 }, { quota: { remaining: 50 } }, { isValid: false, remaining: 50 },
    { error: "private-body", remaining: 50 }, { success: false, remaining: 50 },
    { subscription: {}, remaining: -1 },
    ...[null, "", " ", "NaN", "Infinity", true, {}, []].map((remaining) => ({ remaining }))]) {
    const result = await providerUsage({ ...base, balance: "sub2api" });
    assert.deepEqual(result.windows, []);
    assert.ok(result.error);
    if (body !== null && typeof body === "object" && "error" in body && body.error === "private-body") assert.match(result.error, /private-body/);
  }
});

test("Sub2API partial failures are safe and never probe billing or other roots", async (t) => {
  let mode: string, requests: number;
  mockFetch(t, async (url, init) => {
    requests++;
    assert.equal(url.href, "https://billing.example/v1/usage");
    if (init.headers.get("authorization") === "Bearer configured-key") return Response.json({ remaining: 0 });
    if (mode === "http") return new Response("second-key private", { status: 503 });
    if (mode === "json") return new Response("<html>second-key private</html>");
    throw new Error("second-key private");
  });
  for (mode of ["http", "json", "network"]) {
    requests = 0;
    const result = await providerUsage({ ...base, balance: "sub2api", key: [base.key, "second-key"] });
    assert.deepEqual(result.windows, [{ name: "余额（部分）", balance: 0, aside: true }]);
    assert.equal(result.results[1].error.responseContent, mode === "http" ? "[redacted] private" : mode === "json" ? "<html>[redacted] private</html>" : undefined);
    assert.equal(requests, 2);
  }
});

test("Sub2API key workers share a bounded deadline and retain completed balances", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 60000); return originalTimeout(20); });
  const signals = new Set(), keys = new Set();
  let active = 0, maximum = 0;
  mockFetch(t, async (url, init) => {
    assert.equal(url.pathname, "/v1/usage");
    signals.add(init.signal);
    const key = init.headers.get("authorization");
    keys.add(key);
    if (key === "Bearer configured-key") return Response.json({ remaining: 5 });
    active++; maximum = Math.max(maximum, active);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Deadline did not cancel request")), 2000);
      init.signal.addEventListener("abort", () => { clearTimeout(timer); active--; reject(init.signal.reason); }, { once: true });
    });
  });
  const result = await providerUsage({ ...base, balance: "sub2api", key: [base.key, ...Array.from({ length: 8 }, (_, i) => `stalled-${i}`)] });
  assert.deepEqual(result.windows, [{ name: "余额（部分）", balance: 5, aside: true }]);
  assert.equal(result.results[0].balance, 5);
  assert.ok(result.results.slice(1).every(({ error }) => error?.message));
  assert.equal(signals.size, 1);
  assert.equal(maximum, 4);
  assert.equal(active, 0);
  assert.equal(keys.size, 5, "queued keys must not start after the shared deadline");
});

test("every key falls back independently to the same-origin root without backup URLs", async (t) => {
  const urls: [string, string | null][] = [];
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization");
    urls.push([url.href, key]);
    assert.equal(url.origin, "https://billing.example");
    assert.ok(["Bearer configured-key", "Bearer second-key"].includes(key));
    if (url.pathname.startsWith("/v1/") && key === "Bearer configured-key") return new Response("not supported", { status: 404 });
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 30 } : { total_usage: 1050 });
  });
  assert.deepEqual((await providerUsage({ ...base, baseURL: [base.baseURL, "https://backup.example/v1"], key: [base.key, "second-key"] })).windows, windowFor(39).windows);
  assert.equal(urls.length, 6);
  assert.equal(urls.filter(([url]) => new URL(url).pathname.startsWith("/dashboard/")).length, 2);
  assert.ok(urls.filter(([url]) => new URL(url).pathname.startsWith("/dashboard/")).every(([, key]) => key === "Bearer configured-key"));
});

test("zero and negative remaining balances are displayed rather than treated as unknown", async (t) => {
  let used = 100;
  mockFetch(t, async (url) => Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 1 } : { total_usage: used }));
  assert.deepEqual((await providerUsage(base)).windows, windowFor(0).windows);
  used = 200;
  assert.deepEqual((await providerUsage(base)).windows, windowFor(-1).windows);
});

test("malformed amounts and error payloads never become a zero or NaN balance", async (t) => {
  let subscription: unknown, usage: unknown;
  mockFetch(t, async (url) => Response.json(url.pathname.endsWith("subscription") ? subscription : usage));
  const invalid = [undefined, null, "", "  ", "NaN", "Infinity", "-1", -1, true, {}, []];
  for (const value of invalid) {
    for (const field of ["limit", "used"]) {
      subscription = { hard_limit_usd: field === "limit" ? value : 5 };
      usage = { total_usage: field === "used" ? value : 100 };
      const result = await providerUsage(base);
      assert.deepEqual(result.windows, [], `${field}: ${JSON.stringify(value)}`);
      assert.ok(result.error);
    }
  }
  for (const bad of [{ error: "internal secret" }, { success: false }]) {
    subscription = { hard_limit_usd: 5, ...bad }; usage = { total_usage: 100 };
    assert.deepEqual((await providerUsage(base)).windows, []);
    subscription = { hard_limit_usd: 5 }; usage = { total_usage: 100, ...bad };
    assert.deepEqual((await providerUsage(base)).windows, []);
  }
});

test("network, HTTP and non-JSON failures stay isolated and never expose secrets", async (t) => {
  let mode: string;
  mockFetch(t, async () => {
    if (mode === "network") throw new Error("secret-key https://secret.example/private");
    if (mode === "http") return new Response("secret-key", { status: 401 });
    return new Response("<html>secret-key</html>");
  });
  for (mode of ["network", "http", "json"]) {
    const result = await providerUsage({ ...base, key: "secret-key" });
    assert.deepEqual(result.windows, []);
    assert.doesNotMatch(JSON.stringify(result), /secret-key|secret\.example/);
    assert.equal(!!result.results[0].error.responseContent?.includes("<html>"), mode === "json");
    assert.ok(result.results[0].error.message);
  }
});

test("one shared timeout aborts active keys and skips queued keys and roots without poisoning retries", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 60000); return originalTimeout(20); });
  let recovered = false, requests = 0, aborted = 0;
  const signals = new Set(), seenKeys = new Set();
  const config = { ...base, key: Array.from({ length: 12 }, (_, i) => `timeout-key-${i}`) };
  mockFetch(t, async (url, init) => {
    signals.add(init.signal);
    seenKeys.add(init.headers.get("authorization"));
    requests++;
    if (recovered) return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 20 } : { total_usage: 100 });
    return new Promise((resolve, reject) => {
      const keepAlive = setTimeout(() => reject(new Error("Timeout did not cancel request")), 2000);
      init.signal.addEventListener("abort", () => { clearTimeout(keepAlive); aborted++; reject(init.signal.reason); }, { once: true });
    });
  });
  assert.deepEqual((await providerUsage(config)).windows, []);
  assert.equal(requests, 8); assert.equal(aborted, 8);
  assert.equal(signals.size, 1, "all active keys share one deadline");
  assert.equal(seenKeys.size, 4, "queued keys must not start after the shared deadline");
  recovered = true;
  assert.deepEqual((await providerUsage(config)).windows, windowFor(228).windows);
  assert.equal(signals.size, 2, "retry gets a fresh deadline");
  assert.equal(requests, 32);
});

test("a root API base does not probe the same billing URLs twice", async (t) => {
  let requests = 0;
  mockFetch(t, async () => { requests++; return new Response(null, { status: 404 }); });
  assert.deepEqual((await providerUsage({ ...base, baseURL: "https://billing.example/" })).windows, []);
  assert.equal(requests, 2);
});

test("subscription and usage must come from the same billing root, and failed queries can recover", async (t) => {
  let recovered = false;
  mockFetch(t, async (url) => {
    if (recovered) return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 20 } : { total_usage: 100 });
    const apiRoot = url.pathname.startsWith("/v1/");
    return Response.json(url.pathname.endsWith("subscription") ? (apiRoot ? { hard_limit_usd: 20 } : {}) : (apiRoot ? {} : { total_usage: 100 }));
  });
  assert.deepEqual((await providerUsage(base)).windows, [], "must not mix a limit from /v1 with usage from /");
  recovered = true;
  assert.deepEqual((await providerUsage(base)).windows, windowFor(19).windows);
});

test("apiKey pools are normalized and deduplicated without guessing shared wallets", async (t) => {
  const seen: (string | null)[] = [];
  mockFetch(t, async (url, init) => {
    seen.push(init.headers.get("authorization"));
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 0 });
  });
  const { key: _key, ...config } = base;
  assert.deepEqual((await providerUsage({ ...config, apiKey: [" wallet-a ", "wallet-b", "wallet-a"] })).windows, windowFor(20).windows);
  assert.deepEqual(seen.sort(), ["Bearer wallet-a", "Bearer wallet-a", "Bearer wallet-b", "Bearer wallet-b"]);
});

test("partial pools include zero and negative balances and report only successful/total counts", async (t) => {
  const config = { ...base, key: ["zero-key", "negative-key", "failed-key", " failed-key "] };
  let recovered = false;
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization");
    if (key === "Bearer failed-key" && !recovered) throw new Error("failed-key https://private.example/account");
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 1 } : { total_usage: key === "Bearer negative-key" ? 200 : 100 });
  });
  const result = await providerUsage(config);
  assert.deepEqual(result.windows, [{ name: "余额（部分）", balance: -1, aside: true }]);
  assert.equal(result.error, "余额查询部分成功（2/3）");
  assert.deepEqual(result.results.map(({ id, balance }) => ({ id, balance })), [
    { id: "key-1", balance: 0 }, { id: "key-2", balance: -1 }, { id: "key-3", balance: undefined },
  ]);
  assert.equal(result.results[2].error.message, "[redacted] [redacted URL]");
  assert.doesNotMatch(JSON.stringify(result), /zero-key|negative-key|failed-key|private\.example/);
  recovered = true;
  assert.deepEqual((await providerUsage(config)).windows, windowFor(-1).windows);
});

test("all failed keys retain sanitized per-key reasons and raw HTTP content", async (t) => {
  const keys = ["network-key", "http-key", "json-key", "invalid-key"];
  const seen = new Set();
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization").slice(7);
    seen.add(key);
    if (key === "network-key") throw new Error("network-key https://private.example connection reset");
    if (key === "http-key") return new Response("{\"message\":\"http-key denied\"}", { status: 401 });
    if (key === "json-key") return new Response("<html>json-key secret</html>");
    return Response.json({ hard_limit_usd: "invalid-key secret", total_usage: Infinity });
  });
  const result = await providerUsage({ ...base, key: keys, headers: { "x-secret": "header-secret" } });
  assert.deepEqual(result.windows, []);
  assert.equal(result.results.length, 4);
  assert.deepEqual(result.results.map(({ id }) => id), ["key-1", "key-2", "key-3", "key-4"]);
  assert.match(result.results[0].error.message, /connection reset/);
  assert.match(result.results[1].error.responseContent, /denied/);
  assert.match(result.results[2].error.message, /JSON 解析失败/);
  assert.match(result.results[3].error.message, /无效 billing 数据/);
  assert.deepEqual([...seen].sort(), [...keys].sort());
  assert.doesNotMatch(JSON.stringify(result), /network-key|http-key|json-key|invalid-key|private\.example|header-secret/);
  assert.match(result.results[2].error.responseContent, /html/);
});

test("a nonfinite aggregate never exposes an invalid balance or pretends to be partial", async (t) => {
  mockFetch(t, async (url) => Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: Number.MAX_VALUE } : { total_usage: 0 }));
  const result = await providerUsage({ ...base, key: ["large-a", "large-b"] });
  assert.deepEqual(result.windows, []);
  assert.ok(result.error);
  assert.doesNotMatch(JSON.stringify(result), /large-a|large-b|Infinity|NaN/);
});

test("large key pools run at most four keys concurrently and share one timeout signal", async (t) => {
  const keys = Array.from({ length: 17 }, (_, i) => `pool-key-${i}`);
  const active = new Map<string, number>(), seen = new Map<string, number>(), signals = new Set<AbortSignal>();
  let maxKeys = 0, maxRequests = 0, requests = 0;
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization");
    signals.add(init.signal);
    active.set(key, (active.get(key) ?? 0) + 1);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    requests++;
    maxKeys = Math.max(maxKeys, active.size);
    maxRequests = Math.max(maxRequests, requests);
    await new Promise((resolve) => setTimeout(resolve, 3));
    requests--;
    active.set(key, active.get(key) - 1);
    if (!active.get(key)) active.delete(key);
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 2 } : { total_usage: 100 });
  });
  assert.deepEqual((await providerUsage({ ...base, key: keys })).windows, windowFor(17).windows);
  assert.equal(maxKeys, 4);
  assert.equal(maxRequests, 8, "two billing requests per worker, with no unbounded fan-out");
  assert.equal(signals.size, 1);
  assert.equal(seen.size, keys.length);
  assert.ok([...seen.values()].every((count) => count === 2));
});

test("an early HTTP failure does not release a worker while its sibling is still pending", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", () => originalTimeout(20));
  const keys = Array.from({ length: 15 }, (_, i) => `slow-key-${i}`), seen = new Set();
  let requests = 0;
  mockFetch(t, async (url, init) => {
    requests++;
    seen.add(init.headers.get("authorization"));
    if (url.pathname.endsWith("subscription")) return new Response(null, { status: 401 });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Sibling not cancelled")), 2000);
      init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
    });
  });
  assert.deepEqual((await providerUsage({ ...base, key: keys })).windows, []);
  assert.equal(seen.size, 4);
  assert.equal(requests, 8, "must not accumulate pending siblings or start root retries after expiry");
});

test("a shared timeout preserves completed keys as an explicit partial aggregate", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", () => originalTimeout(20));
  const keys = ["fast-key", ...Array.from({ length: 8 }, (_, i) => `stalled-key-${i}`)];
  const signals = new Set();
  let requests = 0;
  mockFetch(t, async (url, init) => {
    requests++;
    signals.add(init.signal);
    if (init.headers.get("authorization") === "Bearer fast-key") return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 5 } : { total_usage: 100 });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Request not cancelled")), 2000);
      init.signal.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
    });
  });
  const result = await providerUsage({ ...base, key: keys });
  assert.deepEqual(result.windows, [{ name: "余额（部分）", balance: 4, aside: true }]);
  assert.ok(result.results.slice(1).every(({ error }) => error?.message));
  assert.equal(signals.size, 1);
  assert.equal(requests, 10, "queued keys share the same deadline instead of each waiting eight seconds");
});

test("balance aggregation neither consults nor mutates the inference fallback queue", async (t) => {
  const config = { ...base, baseURL: [base.baseURL, "https://backup.example/v1"], key: [base.key, "second-key"] };
  const router = createUpstreamFallback(config, config.id);
  const inference: [string, string | null][] = [];
  const infer: UpstreamFetch = async (url, init) => {
    const pair: [string, string | null] = [url.origin, init.headers.get("authorization")];
    inference.push(pair);
    return new Response("", { status: pair[0] === "https://backup.example" && pair[1] === "Bearer second-key" ? 200 : 401 });
  };
  await router.fetch(`${base.baseURL}/chat/completions`, {}, infer);
  assert.equal(inference.length, 4);
  const billing: [string, string | null][] = [];
  mockFetch(t, async (url, init) => {
    billing.push([url.origin, init.headers.get("authorization")]);
    assert.equal(url.origin, "https://billing.example");
    assert.match(url.pathname, /\/dashboard\/billing\/(subscription|usage)$/);
    if (init.headers.get("authorization") === "Bearer configured-key") return new Response(null, { status: 401 });
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  });
  const expected = { windows: [{ name: "余额（部分）", balance: 9, aside: true }], error: "余额查询部分成功（1/2）" };
  const first = await providerUsage(config);
  assert.deepEqual(first.windows, expected.windows);
  assert.equal(first.error, expected.error);
  assert.equal(billing.filter(([, key]) => key === "Bearer configured-key").length, 4);
  assert.equal(billing.filter(([, key]) => key === "Bearer second-key").length, 2);
  inference.length = 0;
  await router.fetch(`${base.baseURL}/chat/completions`, {}, infer);
  assert.deepEqual(inference, [["https://backup.example", "Bearer second-key"]]);
  const secondUsage = await providerUsage(config);
  assert.deepEqual(secondUsage.windows, expected.windows);
  assert.equal(secondUsage.error, expected.error);
  assert.equal(secondUsage.results[0].id, "key-1");
  assert.equal(secondUsage.results[1].balance, 9);
  assert.deepEqual(config.key, [base.key, "second-key"]);
  assert.deepEqual(config.baseURL, [base.baseURL, "https://backup.example/v1"]);
});

test("balance selection follows global, template and provider precedence in native hooks", async (t) => {
  const requests = [];
  mockFetch(t, async (url, init) => {
    requests.push([url.pathname, init.headers.get("authorization")]);
    if (url.pathname === "/v1/usage") return Response.json({ remaining: 7 });
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  });
  const options = { defaultTemplate: { balance: "sub2api" }, templates: { billing: { balance: "openai" } }, providers: {
    first: { ...base, id: "first", key: { key: "configured-key", balance_key: "configured-key" } },
    second: { ...base, id: "second", key: { key: "second-key", balance_key: "second-key" }, templates: ["billing"] },
    third: { ...base, id: "third", key: "disabled-key", templates: ["billing"], balance: "none" },
  } };
  const first = await plugin(client, options), second = await Provider02(client, options), third = await Provider03(client, options);
  assert.deepEqual(await third.auth.usage(), { windows: [] });
  assert.deepEqual((await first.auth.usage()).windows, windowFor(7).windows);
  assert.deepEqual((await second.auth.usage()).windows, windowFor(9).windows);
  assert.deepEqual(requests, [["/v1/usage", "Bearer configured-key"],
    ["/v1/dashboard/billing/subscription", "Bearer second-key"], ["/v1/dashboard/billing/usage", "Bearer second-key"]]);
});

test("balance queries send the merged global-template-provider headers", async (t) => {
  const requests: [string, Headers][] = [];
  mockFetch(t, async (url, init) => {
    requests.push([url.pathname, init.headers]);
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  });
  const options = { defaultTemplate: { headers: { "x-layer": "global", "x-global": "global" } },
    templates: { shared: { headers: { "X-Layer": "template", "x-template": "template" } } },
    providers: { billing: { ...base, templates: ["shared"], headers: { "x-layer": "provider", "x-provider": "provider" } } } };
  const hooks = await plugin(client, options);
  assert.deepEqual((await hooks.auth.usage()).windows, windowFor(9).windows);
  assert.deepEqual(requests.map(([path]) => path), ["/v1/dashboard/billing/subscription", "/v1/dashboard/billing/usage"]);
  for (const [path, headers] of requests) {
    assert.equal(headers.get("x-global"), "global", path);
    assert.equal(headers.get("x-template"), "template", path);
    assert.equal(headers.get("x-provider"), "provider", path);
    assert.equal(headers.get("x-layer"), "provider", path);
    assert.equal(headers.get("authorization"), "Bearer configured-key", path);
  }
});

test("wafer balance requests use only account auth and protocol headers", async (t) => {
  mockFetch(t, async (_, init) => {
    assert.equal(init.headers.get("x-custom"), null);
    assert.equal(init.headers.get("cookie"), null);
    assert.equal(init.headers.get("authorization"), "Bearer configured-key");
    return Response.json({ remaining: 9 });
  });
  const hooks = await plugin(client, { providers: { billing: { ...base, balance: "sub2api", balanceUseWafer: true,
    headers: { "x-custom": "private", cookie: "private" } } } });
  assert.deepEqual((await hooks.auth.usage()).windows, windowFor(9).windows);
});

test("native usage remains isolated across provider slots", async (t) => {
  mockFetch(t, async (url, init) => {
    const isSecond = url.host === "second.example";
    assert.equal(init.headers.get("authorization"), isSecond ? "Bearer second-key" : "Bearer configured-key");
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: isSecond ? 50 : 20 } : { total_usage: 100 });
  });
  const options = { providers: { first: { ...base, id: "first", key: { key: "configured-key", balance_key: "configured-key" } }, second: { ...base, id: "second", baseURL: "https://second.example/v1", key: { key: "second-key", balance_key: "second-key" } } } };
  const first = await plugin(client, options), second = await Provider02(client, options);
  assert.deepEqual((await first.auth.usage()).windows, windowFor(19).windows);
  assert.deepEqual((await second.auth.usage()).windows, windowFor(49).windows);
});

test("余额仅按需刷新，到期时合并并发查询，强制刷新失败保留旧值", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  let calls = 0;
  const slow = Promise.withResolvers<Response>();
  mockFetch(t, async () => {
    calls++;
    if (calls === 2) return slow.promise;
    if (calls === 3) return new Response(null, { status: 401 });
    return Response.json({ data: { quota: 500000 } });
  });
  const runtime = prepareRuntime({ providers: { billing: { ...base, balance: "newapi", key: { key: base.key, balance_key: "test-wallet" } } } });
  runtime.activate();
  t.after(() => runtime.retire());
  const usage = (force = false) => runtime.usage("billing", "key-1", force);
  assert.deepEqual((await runtime.overview())[0].usage.windows, []);
  assert.equal(calls, 0);
  assert.equal((await usage()).windows[0].balance, 1);
  t.mock.timers.tick(30 * 60_000 - 1);
  assert.equal((await usage()).windows[0].balance, 1);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal((await usage()).windows[0].balance, 1);
  const forced = usage(true);
  assert.equal((await runtime.overview())[0].usage.windows[0].balance, 1);
  slow.resolve(Response.json({ data: { quota: 1000000 } }));
  assert.equal((await forced).windows[0].balance, 2);
  assert.equal(calls, 2);
  assert.ok((await usage(true)).error);
  assert.equal((await usage()).windows[0].balance, 2);
  t.mock.timers.tick(3600000);
  assert.equal(calls, 3);
});


test("余额首次失败时复用错误，退避上限为 30 分钟，配置页可立即重试并重置退避", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let calls = 0;
  let available = false;
  mockFetch(t, async () => {
    calls++;
    return available ? Response.json({ data: { quota: 500000 } }) : new Response(null, { status: 503 });
  });
  const runtime = prepareRuntime({ providers: { billing: { ...base, balance: "newapi", balanceCacheMinutes: 0,
    key: { key: base.key, balance_key: "test-wallet" } } } });
  t.after(() => runtime.retire());
  const usage = (force = false) => runtime.usage("billing", "key-1", force);
  for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
    const before = calls;
    const failure = await usage();
    assert.ok(failure.error);
    t.mock.timers.tick(minutes * 60_000 - 1);
    assert.deepEqual(await usage(), failure);
    assert.equal(calls, before + 1);
    t.mock.timers.tick(1);
  }
  assert.ok((await usage()).error);
  available = true;
  assert.equal((await usage(true)).windows[0].balance, 1);
  available = false;
  assert.ok((await usage()).error);
  t.mock.timers.tick(60_000);
  available = true;
  assert.equal((await usage()).windows[0].balance, 1);
});
