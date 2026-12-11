import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../autocompact.provider.js";
import { providerUsage } from "../lib/provider-balance.js";
import { providerSettings } from "../lib/provider-config.js";
import { createUpstreamFallback } from "../lib/upstream-fallback.js";

const base = { id: "billing", baseURL: "https://billing.example/v1", key: "configured-key", models: { test: {} } };
const client = { client: { auth: { set: async () => {} } } };

function mockFetch(t, implementation) {
  const original = globalThis.fetch;
  globalThis.fetch = implementation;
  t.after(() => { globalThis.fetch = original; });
}

const windowFor = (balance) => ({ windows: [{ name: "余额", balance, aside: true }] });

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
    key: [` ${base.key} `, "second-key", base.key, " second-key "], http1Only: true, rejectUnauthorized: false,
    headers: { "x-custom": "billing-header", authorization: "Bearer stale-header", "x-api-key": "stale-header", "api-key": "stale-header" } };
  const hooks = await plugin(client, { providers: { billing: config } });
  assert.equal(requests, 0, "registration must not fetch balance");
  assert.deepEqual(await hooks.auth.usage(() => { throw new Error("Must not consult saved auth"); }), windowFor(28.03));
  assert.equal(requests, 4);
  assert.deepEqual(credentials.sort(), ["Bearer configured-key", "Bearer configured-key", "Bearer second-key", "Bearer second-key"]);
});

test("balance modes accept legacy booleans and omit usage when disabled", async (t) => {
  let requests = 0;
  mockFetch(t, () => { requests++; throw new Error("Disabled balance must not fetch"); });
  for (const balance of [false, "none"]) {
    const hooks = await plugin(client, { providers: { billing: { ...base, balance } } });
    assert.equal(hooks.auth.usage, undefined);
    assert.deepEqual(await providerUsage({ ...base, balance }), { windows: [] });
  }
  assert.equal(requests, 0);
  for (const balance of [null, "true", "false", "", "OpenAI", 0, {}, []]) assert.throws(() => providerSettings({ ...base, balance }, base.id), /balance/);
  for (const balance of [undefined, true, false, "openai", "sub2api", "none"]) assert.doesNotThrow(() => providerSettings({ ...base, balance }, base.id));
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
    baseURL: ["https://billing.example/proxy/v1", "https://backup.example/v1"], key: [base.key, "second-key", ` ${base.key} `],
    headers: { "x-custom": "retained", "x-api-key": "stale", "api-key": "stale" } };
  const hooks = await plugin(client, { providers: { billing: config } });
  assert.equal(requests.length, 0);
  assert.deepEqual(await hooks.auth.usage(), windowFor(16.25));
  assert.equal(requests.length, 2);
});

test("explicit OpenAI mode preserves the billing calculation", async (t) => {
  mockFetch(t, async (url) => {
    assert.match(url.pathname, /^\/v1\/dashboard\/billing\/(subscription|usage)$/);
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 20 } : { total_usage: 125 });
  });
  assert.deepEqual(await providerUsage({ ...base, balance: "openai" }), windowFor(18.75));
});

test("Sub2API uses remaining without cent conversion and rejects missing, invalid or unlimited amounts", async (t) => {
  let body;
  mockFetch(t, async () => Response.json(body));
  for (const remaining of [0, "0", 12.5, "12.5", -2]) {
    body = { isValid: true, remaining };
    assert.deepEqual(await providerUsage({ ...base, balance: "sub2api" }), windowFor(Number(remaining)));
  }
  for (body of [null, {}, { balance: 50 }, { quota: { remaining: 50 } }, { isValid: false, remaining: 50 },
    { error: "private-body", remaining: 50 }, { success: false, remaining: 50 },
    { subscription: {}, remaining: -1 },
    ...[null, "", " ", "NaN", "Infinity", true, {}, []].map((remaining) => ({ remaining }))]) {
    const result = await providerUsage({ ...base, balance: "sub2api" });
    assert.deepEqual(result.windows, []);
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(result), /private-body/);
  }
});

test("Sub2API partial failures are safe and never probe billing or other roots", async (t) => {
  let mode, requests;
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
    assert.deepEqual(await providerUsage({ ...base, balance: "sub2api", key: [base.key, "second-key"] }), {
      windows: [{ name: "余额（部分）", balance: 0, aside: true }], error: "余额查询部分成功（1/2）",
    });
    assert.equal(requests, 2);
  }
});

test("Sub2API key workers share a bounded deadline and retain completed balances", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 8000); return originalTimeout(20); });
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
  assert.deepEqual(await providerUsage({ ...base, balance: "sub2api", key: [base.key, ...Array.from({ length: 8 }, (_, i) => `stalled-${i}`)] }), {
    windows: [{ name: "余额（部分）", balance: 5, aside: true }], error: "余额查询部分成功（1/9）",
  });
  assert.equal(signals.size, 1);
  assert.equal(maximum, 4);
  assert.equal(active, 0);
  assert.equal(keys.size, 5, "queued keys must not start after the shared deadline");
});

test("every key falls back independently to the same-origin root without backup URLs", async (t) => {
  const urls = [];
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization");
    urls.push([url.href, key]);
    assert.equal(url.origin, "https://billing.example");
    assert.ok(["Bearer configured-key", "Bearer second-key"].includes(key));
    if (url.pathname.startsWith("/v1/") && key === "Bearer configured-key") return new Response("not supported", { status: 404 });
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 30 } : { total_usage: 1050 });
  });
  assert.deepEqual(await providerUsage({ ...base, baseURL: [base.baseURL, "https://backup.example/v1"], key: [base.key, "second-key"] }), windowFor(39));
  assert.equal(urls.length, 6);
  assert.equal(urls.filter(([url]) => new URL(url).pathname.startsWith("/dashboard/")).length, 2);
  assert.ok(urls.filter(([url]) => new URL(url).pathname.startsWith("/dashboard/")).every(([, key]) => key === "Bearer configured-key"));
});

test("zero and negative remaining balances are displayed rather than treated as unknown", async (t) => {
  let used = 100;
  mockFetch(t, async (url) => Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 1 } : { total_usage: used }));
  assert.deepEqual(await providerUsage(base), windowFor(0));
  used = 200;
  assert.deepEqual(await providerUsage(base), windowFor(-1));
});

test("malformed amounts and error payloads never become a zero or NaN balance", async (t) => {
  let subscription, usage;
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
  let mode;
  mockFetch(t, async () => {
    if (mode === "network") throw new Error("secret-key https://secret.example/private");
    if (mode === "http") return new Response("secret-key", { status: 401 });
    return new Response("<html>secret-key</html>");
  });
  for (mode of ["network", "http", "json"]) {
    const result = await providerUsage(base);
    assert.deepEqual(result.windows, []);
    assert.doesNotMatch(JSON.stringify(result), /secret-key|secret\.example|<html>/);
    assert.ok(result.error);
  }
});

test("one shared timeout aborts active keys and skips queued keys and roots without poisoning retries", async (t) => {
  const originalTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms) => { assert.equal(ms, 8000); return originalTimeout(20); });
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
  assert.deepEqual(await providerUsage(config), windowFor(228));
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
  assert.deepEqual(await providerUsage(base), windowFor(19));
});

test("apiKey pools are normalized and deduplicated without guessing shared wallets", async (t) => {
  const seen = [];
  mockFetch(t, async (url, init) => {
    seen.push(init.headers.get("authorization"));
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 0 });
  });
  const { key: _key, ...config } = base;
  assert.deepEqual(await providerUsage({ ...config, apiKey: [" wallet-a ", "wallet-b", "wallet-a"] }), windowFor(20));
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
  assert.deepEqual(result, { windows: [{ name: "余额（部分）", balance: -1, aside: true }], error: "余额查询部分成功（2/3）" });
  assert.doesNotMatch(JSON.stringify(result), /zero-key|negative-key|failed-key|private\.example/);
  recovered = true;
  assert.deepEqual(await providerUsage(config), windowFor(-1));
});

test("all failed keys return no balance window and no upstream error details", async (t) => {
  const keys = ["network-key", "http-key", "json-key", "invalid-key"];
  const seen = new Set();
  mockFetch(t, async (url, init) => {
    const key = init.headers.get("authorization").slice(7);
    seen.add(key);
    if (key === "network-key") throw new Error("network-key https://private.example");
    if (key === "http-key") return new Response("http-key secret", { status: 401 });
    if (key === "json-key") return new Response("<html>json-key secret</html>");
    return Response.json({ hard_limit_usd: "invalid-key secret", total_usage: Infinity });
  });
  const result = await providerUsage({ ...base, key: keys });
  assert.deepEqual(result.windows, []);
  assert.ok(result.error);
  assert.deepEqual([...seen].sort(), [...keys].sort());
  assert.doesNotMatch(JSON.stringify(result), /network-key|http-key|json-key|invalid-key|private\.example|secret|html/);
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
  const active = new Map(), seen = new Map(), signals = new Set();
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
  assert.deepEqual(await providerUsage({ ...base, key: keys }), windowFor(17));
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
  assert.deepEqual(await providerUsage({ ...base, key: keys }), {
    windows: [{ name: "余额（部分）", balance: 4, aside: true }], error: "余额查询部分成功（1/9）",
  });
  assert.equal(signals.size, 1);
  assert.equal(requests, 10, "queued keys share the same deadline instead of each waiting eight seconds");
});

test("balance aggregation neither consults nor mutates the inference fallback queue", async (t) => {
  const config = { ...base, baseURL: [base.baseURL, "https://backup.example/v1"], key: [base.key, "second-key"] };
  const router = createUpstreamFallback(config, config.id);
  const inference = [];
  const infer = async (url, init) => {
    const pair = [url.origin, init.headers.get("authorization")];
    inference.push(pair);
    return new Response("", { status: pair[0] === "https://backup.example" && pair[1] === "Bearer second-key" ? 200 : 401 });
  };
  await router.fetch(`${base.baseURL}/chat/completions`, {}, infer);
  assert.equal(inference.length, 4);
  const billing = [];
  mockFetch(t, async (url, init) => {
    billing.push([url.origin, init.headers.get("authorization")]);
    assert.equal(url.origin, "https://billing.example");
    assert.match(url.pathname, /\/dashboard\/billing\/(subscription|usage)$/);
    if (init.headers.get("authorization") === "Bearer configured-key") return new Response(null, { status: 401 });
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
  });
  const expected = { windows: [{ name: "余额（部分）", balance: 9, aside: true }], error: "余额查询部分成功（1/2）" };
  assert.deepEqual(await providerUsage(config), expected);
  assert.equal(billing.filter(([, key]) => key === "Bearer configured-key").length, 4);
  assert.equal(billing.filter(([, key]) => key === "Bearer second-key").length, 2);
  inference.length = 0;
  await router.fetch(`${base.baseURL}/chat/completions`, {}, infer);
  assert.deepEqual(inference, [["https://backup.example", "Bearer second-key"]]);
  assert.deepEqual(await providerUsage(config), expected);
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
  const { Provider02, Provider03 } = await import("../autocompact.provider.js");
  const options = { global: { balance: "sub2api" }, templates: { billing: { balance: "openai" } }, providers: {
    first: { ...base, id: "first" },
    second: { ...base, id: "second", key: "second-key", templates: ["billing"] },
    third: { ...base, id: "third", key: "disabled-key", templates: ["billing"], balance: "none" },
  } };
  const first = await plugin(client, options), second = await Provider02(client, options), third = await Provider03(client, options);
  assert.equal(third.auth.usage, undefined);
  assert.deepEqual(await first.auth.usage(), windowFor(7));
  assert.deepEqual(await second.auth.usage(), windowFor(9));
  assert.deepEqual(requests, [["/v1/usage", "Bearer configured-key"],
    ["/v1/dashboard/billing/subscription", "Bearer second-key"], ["/v1/dashboard/billing/usage", "Bearer second-key"]]);
});

test("native usage remains isolated across provider slots", async (t) => {
  mockFetch(t, async (url, init) => {
    const isSecond = url.host === "second.example";
    assert.equal(init.headers.get("authorization"), isSecond ? "Bearer second-key" : "Bearer configured-key");
    return Response.json(url.pathname.endsWith("subscription") ? { hard_limit_usd: isSecond ? 50 : 20 } : { total_usage: 100 });
  });
  const { Provider02 } = await import("../autocompact.provider.js");
  const options = { providers: { first: { ...base, id: "first" }, second: { ...base, id: "second", baseURL: "https://second.example/v1", key: "second-key" } } };
  const first = await plugin(client, options), second = await Provider02(client, options);
  assert.deepEqual(await first.auth.usage(), windowFor(19));
  assert.deepEqual(await second.auth.usage(), windowFor(49));
});
