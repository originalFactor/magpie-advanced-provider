import assert from "node:assert/strict";
import { before, test } from "node:test";
import plugin, { Provider02, clearFaviconCache } from "../autocompact.provider.js";
import { apiBase, providerAccounts, providerSettings, accountHeaders } from "../lib/provider-config.js";
import { configurations } from "../lib/provider-plugin.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const inputs = { baseURL: "https://a.example/v1/" };
const client = { client: { auth: { set: async () => { } } } };
const networkFetch = globalThis.fetch;
before(() => {
    clearFaviconCache();
    globalThis.fetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr === "https://pi.dev/api/models")
            return Response.json({});
        // Default: reject favicon requests for test domains to avoid real network calls
        if (init?.credentials === "omit" && urlStr.includes(".example"))
            return new Response(null, { status: 404 });
        return networkFetch(url, init);
    };
});
test("API key entries expand to auth accounts under one provider and keep each pool together", () => {
    const accounts = providerAccounts({ id: "p", key: ["single-key", { key: "bound-key", cred: "credentials" },
            { id: "keypool1", name: "KeyPool 1", keys: ["pool-a", { key: "pool-b", cred: "pool-credentials" }] }] }, "p");
    assert.deepEqual(accounts.map(({ authKey, config }) => [authKey, config.id, config.name, config.key]), [
        ["p", "p", "p (key-1)", "single-key"], ["p#key-2", "p", "p (key-2)", "bound-key"],
        ["p#keypool1", "p", "KeyPool 1", ["pool-a", "pool-b"]],
    ]);
    assert.deepEqual(accounts[1].config.credentialBindings, [{ key: "bound-key", cred: "credentials" }]);
    assert.deepEqual(accounts[2].config.credentialBindings, [{ key: "pool-a" }, { key: "pool-b", cred: "pool-credentials" }]);
    assert.throws(() => providerSettings({ id: "p", baseURL: inputs.baseURL, key: "key", keyPools: { old: ["key"] } }, "p"), /keyPools 已移除/);
    assert.throws(() => providerSettings({ id: "p", baseURL: inputs.baseURL, key: "key", models: { old: { keyPools: "pool" } } }, "p"), /models.keyPools 已移除/);
});
test("global and ordered templates merge before provider overrides", () => {
    const options = { global: { maxMessages: 10, summary: { enabled: true, maxTokens: 100 } },
        templates: { base: { maxMessages: 20, summary: { maxInputChars: 500 } }, strict: { maxMessages: 30, summary: { enabled: false } } },
        providers: { test: { templates: ["base", "strict"], maxMessages: 40, summary: { maxTokens: 200 }, key: "configured-key" } } };
    assert.deepEqual(configurations(options).map(({ id, maxMessages, summary }) => ({ id, maxMessages, summary })), [{ id: "test", maxMessages: 40,
            summary: { enabled: false, maxTokens: 200, maxInputChars: 500 } }]);
    assert.throws(() => configurations({ templates: [], providers: {} }), /templates/);
    assert.throws(() => configurations({ templates: { bad: [] }, providers: {} }), /模板/);
    assert.throws(() => configurations({ templates: {}, providers: { test: { templates: ["missing"] } } }), /引用/);
});
test("Agent headers pass through and configured headers override in global-template-provider order", async (t) => {
    const requests = [], original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        requests.push({ url: String(url), headers: init.headers });
        return Response.json({ data: [] });
    };
    t.after(() => { globalThis.fetch = original; });
    const hooks = await plugin.server(client, { global: { headers: { "x-layer": "global", "x-global": "global" } },
        templates: { base: { headers: { "x-layer": "template", "x-template": "template" } } },
        providers: { test: { templates: ["base"], baseURL: inputs.baseURL, key: "configured-key", models: ["test"],
                headers: { "x-layer": "provider", "x-provider": "provider" } } } });
    const loader = await hooks.auth.loader();
    const response = await loader.fetch("https://a.example/v1/models", { headers: { "x-agent": "agent", "x-layer": "agent" } });
    assert.equal(response.status, 200);
    assert.equal(requests[0].headers.get("x-agent"), "agent");
    assert.equal(requests[0].headers.get("x-global"), "global");
    assert.equal(requests[0].headers.get("x-template"), "template");
    assert.equal(requests[0].headers.get("x-provider"), "provider");
    assert.equal(requests[0].headers.get("x-layer"), "provider");
});
test("unconfigured installation registers no providers or login entry", async () => {
    for (const options of [undefined, {}, { providers: {} }]) {
        assert.deepEqual(await plugin.server({}, options), {});
        assert.deepEqual(await Provider02({}, options), {});
    }
    assert.deepEqual(await plugin.server({}, { providers: { disabled: { enabled: false } } }), {});
});
test("removed top-level provider explicitly requires migration before writes", async () => {
    let writes = 0;
    for (const provider of [null, undefined, {}, { enabled: false }, { baseURL: inputs.baseURL, key: "key" }]) {
        await assert.rejects(plugin.server({ client: { auth: { set: () => writes++ } } }, { provider }), /provider.*已移除.*providers/);
    }
    assert.equal(writes, 0);
});
test("configured providers expose no login methods and ignore old account form metadata", async () => {
    const hooks = await plugin.server(client, { providers: { configured: {
                baseURL: inputs.baseURL, key: "configured-key", models: ["model-a"],
            } } });
    assert.equal(hooks.auth.provider, "configured");
    assert.deepEqual(hooks.auth.methods, []);
    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.configured.name, "configured");
    assert.equal(cfg.provider.configured.models["model-a"].tool_call, true);
    const loader = await hooks.auth.loader(async () => ({ type: "api", key: "configured-key" }));
    assert.equal(loader.baseURL, "https://a.example/v1");
    const models = await hooks.provider.models({ models: cfg.provider.configured.models }, { auth: {
            key: "configured-key", metadata: { autocompact: { baseURL: "https://stale.example/v1", models: ["stale-model"] } },
        } });
    assert.deepEqual(Object.keys(models), ["model-a"]);
    assert.equal((await loader.fetch("https://stale.example/v1/responses")).status, 400);
    assert.equal((await loader.fetch("https://a.example/v1evil/responses")).status, 400);
});
test("non-Responses providers select native SDKs without login or retired compression modes", async () => {
    for (const [protocol, npm, path] of [["chat", "@ai-sdk/openai-compatible", "chat/completions"], ["anthropic", "@ai-sdk/anthropic", "messages"]]) {
        const config = { protocol, baseURL: inputs.baseURL, key: "configured-key", models: ["test"], maxMessages: 80, mode: "responses" };
        const settings = providerSettings(config, "test");
        assert.equal(settings.npm, npm);
        assert.equal(settings.transportOptions.providers.test.mode, undefined);
        assert.equal(settings.transportOptions.providers.test.stateful.url, "https://a.example/v1/" + path);
        const hooks = await plugin.server(client, { providers: { test: config } });
        const cfg = {};
        await hooks.config(cfg);
        assert.equal(cfg.provider.test.npm, npm);
        assert.deepEqual(hooks.auth.methods, []);
        const model = await hooks.provider.models({ models: settings.models });
        assert.equal(model.test.name, "test");
    }
    assert.throws(() => providerSettings({ protocol: "invalid", baseURL: inputs.baseURL }, "test"), /protocol/);
});
test("configuration validates thresholds, URLs and protocol before registration", async () => {
    const base = { baseURL: inputs.baseURL, key: "configured-key", models: ["test"] };
    for (const change of [
        { baseURL: "file:///tmp/test" }, { baseURL: "https://user:pass@example.com/v1" },
        { baseURL: "https://example.com/v1/responses" }, { maxMessages: -1 }, { maxMessages: 2.5 },
        { maxRequests: -1 }, { maxRequests: 2.5 }, { enablePack: "false" }, { protocol: "invalid" }, { diagnostics: "true" },
        ...[0, -0.1, 1.1, null, "0.5"].map((compactionTargetRatio) => ({ compactionTargetRatio })),
        ...[0, -1, 1.5, null, "0.5"].map((maxRetainedRatio) => ({ maxRetainedRatio })),
        { maxRetainedMessages: 2 },
        ...["", "  ", "custom", null, 1, {}, []].map((compactionNotice) => ({ compactionNotice })),
        ...["", "  ", null, 0, 1, {}, []].map((contextWindowPrompt) => ({ contextWindowPrompt })),
        ...[null, 0, 1, "true", "false", {}, []].map((http1Only) => ({ http1Only })),
        ...[null, 0, 1, "true", "false", {}, []].map((rejectUnauthorized) => ({ rejectUnauthorized })),
        ...[null, 0, 1, "true", "false", {}, []].map((enableWebSocket) => ({ enableWebSocket })),
        ...[null, 0, 1, "true", "false", {}, []].map((enableSearch) => ({ enableSearch })),
        ...["", "  ", null, 0, 1, {}, []].map((icon) => ({ icon })),
        { protocol: "chat", enableWebSocket: true },
        { protocol: "anthropic", enableWebSocket: true },
        { protocol: "chat", enableSearch: true },
    ])
        await assert.rejects(plugin.server(client, { providers: { test: { ...base, ...change } } }));
    assert.equal(providerSettings({ ...base, compactionTargetRatio: 0.25 }, "test").transportOptions.providers.test.compactionTargetRatio, 0.25);
    for (const contextWindowPrompt of [false, true, "窗口 {n} 条；请批量调用工具。"])
        assert.equal(providerSettings({ ...base, contextWindowPrompt }, "test").transportOptions.providers.test.contextWindowPrompt, contextWindowPrompt);
    for (const http1Only of [false, true])
        assert.equal(providerSettings({ ...base, http1Only }, "test").transportOptions.providers.test.http1Only, http1Only);
    for (const rejectUnauthorized of [false, true])
        assert.equal(providerSettings({ ...base, rejectUnauthorized }, "test").transportOptions.providers.test.rejectUnauthorized, rejectUnauthorized);
    assert.equal(apiBase("https://example.com/v1///").href, "https://example.com/v1/");
});
test("Anthropic discovery uses configured x-api-key and version without stale bearer auth", async (t) => {
    const headers = accountHeaders({ authorization: "Bearer stale-key", "x-api-key": "stale-key" }, "real-key", "anthropic");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-api-key"), "real-key");
    assert.equal(headers.get("anthropic-version"), "2023-06-01");
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        assert.equal(String(url), "https://a.example/v1/models");
        assert.equal(init.headers.get("authorization"), null);
        assert.equal(init.headers.get("x-api-key"), "configured-key");
        assert.equal(init.headers.get("anthropic-version"), "2023-06-01");
        assert.deepEqual(init.tls, { rejectUnauthorized: false });
        return Response.json({ data: [{ id: "claude-test" }] });
    };
    const hooks = await plugin.server(client, { providers: { anthropic: { baseURL: inputs.baseURL, key: "configured-key", protocol: "anthropic", rejectUnauthorized: false } } });
    const cfg = {};
    await hooks.config(cfg);
    assert.deepEqual(Object.keys(cfg.provider.anthropic.models), ["claude-test"]);
    const models = await hooks.provider.models({ models: {} });
    assert.equal(models["claude-test"].api.npm, "@ai-sdk/anthropic");
});
test("icon, enableWebSocket and enableSearch register provider capabilities", async () => {
    const configs = [
        { id: "explicit-icon", baseURL: inputs.baseURL, key: "key", models: ["test"], icon: "https://example.com/icon.png" },
        { id: "with-websocket", baseURL: inputs.baseURL, key: "key", models: ["test"], protocol: "responses", enableWebSocket: true },
        { id: "with-search", baseURL: inputs.baseURL, key: "key", models: ["test"], protocol: "responses", enableSearch: true },
        { id: "with-alpha", baseURL: inputs.baseURL, key: "key", models: ["test"], protocol: "responses", enableAlphaSearch: true },
        { id: "anthropic-search", baseURL: inputs.baseURL, key: "key", models: ["test"], protocol: "anthropic", enableSearch: true },
        { id: "all-features", baseURL: inputs.baseURL, key: "key", models: ["test"], protocol: "responses",
            icon: "/path/to/icon.svg", enableWebSocket: true, enableSearch: true, enableAlphaSearch: true },
    ];
    for (const config of configs) {
        const hooks = await plugin.server(client, { providers: { [config.id]: config } });
        const cfg = {};
        await hooks.config(cfg);
        const provider = cfg.provider[config.id];
        if (config.icon)
            assert.equal(provider.icon, config.icon);
        if (config.enableWebSocket)
            assert.equal(provider.webSocket, true);
        else
            assert.equal(provider.webSocket, undefined);
        if (config.enableSearch || config.enableAlphaSearch)
            assert.equal(provider.searches, true);
        else
            assert.equal(provider.searches, false);
    }
});
test("icon auto-discovers from the site root and caches the image result", async (t) => {
    clearFaviconCache(); // Clear cache before test
    const original = globalThis.fetch;
    let fetchCount = 0;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr === "https://a.example/favicon.ico") {
            fetchCount++;
            assert.equal(init.method, undefined, "GET works even when the site rejects HEAD");
            return new Response(null, { status: 200, headers: { "content-type": "image/x-icon" } });
        }
        if (urlStr === "https://pi.dev/api/models")
            return Response.json({});
        if (init?.credentials === "omit" && urlStr.includes(".example"))
            return new Response(null, { status: 404 });
        return original(url, init);
    };
    // First registration discovers and caches
    const hooks1 = await plugin.server(client, { providers: { test1: { baseURL: inputs.baseURL, key: "key", models: ["test"] } } });
    const cfg1 = {};
    await hooks1.config(cfg1);
    assert.equal(cfg1.provider.test1.icon, "https://a.example/favicon.ico");
    assert.equal(fetchCount, 1);
    // Second registration uses cache
    const hooks2 = await plugin.server(client, { providers: { test2: { baseURL: inputs.baseURL, key: "key", models: ["test"] } } });
    const cfg2 = {};
    await hooks2.config(cfg2);
    assert.equal(cfg2.provider.test2.icon, "https://a.example/favicon.ico");
    assert.equal(fetchCount, 1); // No additional fetch
});
test("icon discovery rejects SPA fallback HTML and follows the homepage SVG declaration", async (t) => {
    clearFaviconCache();
    const original = globalThis.fetch, requests = [];
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        url = String(url);
        requests.push({ url, init });
        if (url === "https://site.example/favicon.ico")
            return new Response("<!doctype html><html>SPA fallback</html>", { headers: { "content-type": "text/html" } });
        if (url === "https://site.example/")
            return new Response('<html><head><link rel="icon" type="image/svg+xml" href="/logo.svg" /></head></html>', { headers: { "content-type": "text/html; charset=utf-8" } });
        if (url === "https://site.example/logo.svg")
            return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
        throw new Error(`Unexpected URL ${url}`);
    };
    const options = { providers: { test: { baseURL: "https://site.example/v1", key: "private-key", headers: { "x-private": "secret" }, models: { test: {} } } } };
    const hooks = await plugin.server(client, options), cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.test.icon, "https://site.example/logo.svg");
    assert.deepEqual(requests.map(({ url }) => url), ["https://site.example/favicon.ico", "https://site.example/", "https://site.example/logo.svg"]);
    for (const { init } of requests) {
        assert.equal(init.headers, undefined);
        assert.equal(init.credentials, "omit");
    }
    // Different API paths on the same origin can use the successful public-site cache.
    const second = await plugin.server(client, { providers: { test: { ...options.providers.test, baseURL: "https://site.example/api/v2" } } });
    const cfg2 = {};
    await second.config(cfg2);
    assert.equal(cfg2.provider.test.icon, cfg.provider.test.icon);
    assert.equal(requests.length, 3);
});
test("homepage icons resolve relative URLs, base tags, CDN URLs and HTML entities", async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    for (const [html, expected] of [
        ["<LINK HREF='logo.svg' REL='shortcut ICON'>", "https://site.example/logo.svg"],
        ['<base href="/assets/"><link href="icon.png?v=1&amp;size=32" rel="apple-touch-icon">', "https://site.example/assets/icon.png?v=1&size=32"],
        ['<link rel=icon href=https://cdn.example/site.png>', "https://cdn.example/site.png"],
    ]) {
        clearFaviconCache();
        const urls = [];
        globalThis.fetch = async (url, init) => {
            url = String(url);
            urls.push(url);
            assert.equal(init.headers, undefined);
            if (url.endsWith("/favicon.ico"))
                return new Response(null, { status: 405 });
            if (url === "https://site.example/")
                return new Response(html, { headers: { "content-type": "text/html" } });
            if (url === expected)
                return new Response("image", { headers: { "content-type": "image/png" } });
            throw new Error(`Unexpected URL ${url}`);
        };
        const hooks = await plugin.server(client, { providers: { test: { baseURL: "https://site.example/v1", key: "key", models: { test: {} } } } });
        const cfg = {};
        await hooks.config(cfg);
        assert.equal(cfg.provider.test.icon, expected);
        assert.equal(urls.at(-1), expected);
    }
});
test("icon discovery skips unsafe or non-image links and respects transport settings without sharing insecure cache", async (t) => {
    clearFaviconCache();
    const original = globalThis.fetch, requests = [];
    t.after(() => { globalThis.fetch = original; });
    const html = '<link rel="icon" href="javascript:alert(1)"><link rel="icon" href="https://user:pass@site.example/private.svg"><link rel="icon" href="/fake.svg"><link rel="icon" href="//cdn.example/real.svg">';
    globalThis.fetch = async (url, init) => {
        url = String(url);
        requests.push({ url, init });
        if (url.endsWith("/favicon.ico"))
            return new Response(null, { status: 404 });
        if (url === "https://site.example/")
            return new Response(html, { headers: { "content-type": "text/html" } });
        if (url === "https://site.example/fake.svg")
            return new Response("not an image", { headers: { "content-type": "text/html" } });
        if (url === "https://cdn.example/real.svg")
            return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
        throw new Error(`Unexpected URL ${url}`);
    };
    const config = { baseURL: "https://site.example/v1", key: "key", models: { test: {} }, http1Only: true, rejectUnauthorized: false };
    const hooks = await plugin.server(client, { providers: { test: config } }), cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.test.icon, "https://cdn.example/real.svg");
    assert.equal(requests.length, 4);
    for (const { init } of requests) {
        assert.equal(init.protocol, "http1.1");
        assert.deepEqual(init.tls, { rejectUnauthorized: false });
        assert.equal(init.headers, undefined);
    }
    const normal = await plugin.server(client, { providers: { test: { ...config, http1Only: false, rejectUnauthorized: true } } });
    await normal.config({});
    assert.equal(requests.length, 8, "insecure probes must not satisfy normally verified discovery");
    for (const { init } of requests.slice(4)) {
        assert.equal(init.tls, undefined);
        assert.equal(init.protocol, undefined);
    }
});
test("explicit icons bypass all automatic discovery", async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw new Error("No discovery expected"); };
    const hooks = await plugin.server(client, { providers: { test: { baseURL: inputs.baseURL, key: "key", models: { test: {} }, icon: "/local/icon.svg" } } });
    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.test.icon, "/local/icon.svg");
    assert.equal(requests, 0);
});
test("icon discovery retries after a transient failure", async (t) => {
    clearFaviconCache(); // Clear cache before test
    const original = globalThis.fetch;
    let faviconRequests = 0;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        const urlStr = String(url);
        if (urlStr === "https://nofavicon.example/favicon.ico") {
            faviconRequests++;
            return faviconRequests === 1 ? new Response(null, { status: 503 }) : new Response(null, { status: 200, headers: { "content-type": "image/x-icon" } });
        }
        if (urlStr === "https://pi.dev/api/models")
            return Response.json({});
        if (init?.credentials === "omit" && urlStr.includes(".example"))
            return new Response(null, { status: 404 });
        return original(url, init);
    };
    const options = { providers: { test: { baseURL: "https://nofavicon.example/v1", key: "key", models: ["test"] } } };
    const hooks = await plugin.server(client, options);
    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.test.icon, undefined);
    const retryHooks = await plugin.server(client, options);
    const retryCfg = {};
    await retryHooks.config(retryCfg);
    assert.equal(retryCfg.provider.test.icon, "https://nofavicon.example/favicon.ico");
    assert.equal(faviconRequests, 2);
});
test("multiple explicit providers register independent native hooks and configured credentials", async () => {
    const { Provider02, Provider03 } = await import("../autocompact.provider.js");
    const saved = [], input = { client: { auth: { set: async (v) => saved.push(v) } } };
    const options = { providers: {
            first: { baseURL: "https://first.example/v1", models: ["a"], key: "first-key", maxTurns: 3 },
            second: { baseURL: "https://second.example/v1", models: ["b"], apiKey: "second-key", maxMessages: 20 },
        } };
    const a = await plugin.server(input, options), b = await Provider02(input, options);
    assert.deepEqual(await Provider03(input, options), {});
    assert.equal(a.auth.provider, "first");
    assert.equal(b.auth.provider, "second");
    const cfg = {};
    await a.config(cfg);
    await b.config(cfg);
    assert.deepEqual(Object.keys(cfg.provider), ["first", "second"]);
    assert.deepEqual(saved.map((v) => [v.path.id, v.body.key]), [["first", "first-key"], ["second", "second-key"]]);
    assert.doesNotMatch(JSON.stringify(cfg), /first-key|second-key/);
    assert.equal((await b.auth.loader(async () => null)).baseURL, "https://second.example/v1");
});
test("each API key entry registers as one auth account of the same Magpie provider", async () => {
    const { Provider02, Provider03 } = await import("../autocompact.provider.js");
    const saved = [], input = { client: { auth: { set: async (value) => saved.push(value) } } };
    const options = { providers: { main: { baseURL: inputs.baseURL, models: ["test"], key: ["first-key", { key: "second-key", cred: "second-credential" },
                    { id: "pool1", name: "Pool One", keys: ["pool-a", { key: "pool-b", cred: "pool-credential" }] }] } } };
    const hooks = await plugin.server(input, options);
    assert.equal(hooks.auth.provider, "main");
    assert.deepEqual(await Provider02(input, options), {});
    assert.deepEqual(await Provider03(input, options), {});
    const cfg = {};
    await hooks.config(cfg);
    assert.deepEqual(saved.map(({ path, body }) => [path.id, body.key, body.accountId]), [
        ["main", "first-key", "main (key-1)"], ["main#key-2", "second-key", "main (key-2)"], ["main#pool1", "pool-a", "Pool One"],
    ]);
    assert.deepEqual(Object.keys(cfg.provider), ["main"]);
    assert.equal(cfg.provider.main.name, "main");
});
test("invalid multi-provider configuration is rejected before credential writes", async () => {
    const { Provider02 } = await import("../autocompact.provider.js");
    const good = { baseURL: "https://example.com/v1", models: ["test"], maxTurns: 3, key: "key" };
    let writes = 0;
    const input = { client: { auth: { set: async () => writes++ } } };
    for (const options of [
        { provider: good, providers: {} }, { providers: [] }, { providers: null },
        { providers: { missing: { ...good, key: undefined } } },
        { providers: { first: good, second: { ...good, key: "" } } },
        { providers: { first: { ...good, apiKey: "different-key" } } },
        { providers: { first: { ...good, id: "other" } } },
        { providers: { "invalid#id": good } },
        { providers: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${i}`, good])) },
    ])
        await assert.rejects(plugin.server(input, options));
    assert.equal(writes, 0);
    assert.deepEqual(await plugin.server(input, { providers: {} }), {});
    assert.deepEqual(await Provider02(input, {}), {});
    const disabled = await plugin.server(input, { providers: { off: { enabled: false }, on: good } });
    assert.deepEqual(disabled, {});
    assert.equal((await Provider02(input, { providers: { off: { enabled: false }, on: good } })).auth.provider, "on");
});
test("omitted models are discovered at startup and refreshed when Magpie requests models", async (t) => {
    clearFaviconCache(); // Clear cache before test
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    let calls = 0;
    globalThis.fetch = async (url, init) => {
        const urlStr = String(url);
        // Ignore public favicon and homepage requests.
        if (init.credentials === "omit") {
            return new Response(null, { status: 404 });
        }
        calls++;
        assert.equal(urlStr, "https://example.com/v1/models");
        assert.equal(init.headers.get("authorization"), "Bearer configured-key");
        assert.equal(init.headers.get("openai-project"), "project-a");
        assert.equal(init.redirect, "error");
        assert.equal(init.protocol, "http1.1");
        return Response.json({ data: [{ id: "a" }, { id: "a" }, { id: "b" }, {}] });
    };
    const hooks = await plugin.server({ client: { auth: { set: async () => { } } } }, { providers: { autocompact: {
                baseURL: "https://example.com/v1", key: "configured-key", headers: { "openai-project": "project-a" }, maxMessages: 80, http1Only: true,
            } } });
    const cfg = {};
    await hooks.config(cfg);
    assert.deepEqual(Object.keys(cfg.provider.autocompact.models), ["a", "b"]);
    const models = await hooks.provider.models({ models: {} });
    assert.equal(models.a.api.url, "https://example.com/v1");
    assert.equal(calls, 2);
});
test("each key account discovers its own models and manual models filter by key ID", async (t) => {
    const original = globalThis.fetch, requests = [];
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        if (init.credentials === "omit")
            return new Response(null, { status: 404 });
        requests.push([String(url), init.headers.get("authorization")]);
        const key = init.headers.get("authorization");
        if (String(url).endsWith("/models"))
            return Response.json({ data: [{ id: key.includes("alpha") ? "model-a" : "model-b" }] });
        throw new Error(`Unexpected request ${url}`);
    };
    const options = { providers: { service: { baseURL: inputs.baseURL, key: [
                    { id: "alpha", name: "Alpha", key: "alpha-key" }, { id: "beta", name: "Beta", key: "beta-key" },
                ] } } };
    const hooks = await plugin(client, options);
    const cfg = {};
    await hooks.config(cfg);
    assert.deepEqual(Object.keys(cfg.provider.service.models), ["model-a"]);
    const beta = await hooks.provider.models({ models: cfg.provider.service.models }, { auth: { key: "beta-key" } });
    assert.deepEqual(Object.keys(beta), ["model-b"]);
    assert.deepEqual(requests.map(([, key]) => key), ["Bearer alpha-key", "Bearer beta-key"]);
    const manual = { providers: { service: { baseURL: inputs.baseURL, key: [
                    { id: "alpha", key: "alpha-key" }, { id: "beta", key: "beta-key" },
                ], models: { shared: {}, onlyAlpha: { keys: ["alpha"] }, onlyBeta: { keys: "beta" } } } } };
    const manualHooks = await plugin(client, manual);
    const manualCfg = {};
    await manualHooks.config(manualCfg);
    assert.deepEqual(Object.keys(manualCfg.provider.service.models), ["shared", "onlyAlpha", "onlyBeta"]);
    assert.deepEqual(Object.keys(await manualHooks.provider.models({ models: manualCfg.provider.service.models }, { auth: { key: "alpha-key" } })), ["shared", "onlyAlpha"]);
    assert.deepEqual(Object.keys(await manualHooks.provider.models({ models: manualCfg.provider.service.models }, { auth: { key: "beta-key" } })), ["shared", "onlyBeta"]);
});
test("model discovery retries with configured credentials and treats an unknown stored key as no account", async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    let calls = 0;
    globalThis.fetch = async (url, init) => {
        if (init.credentials === "omit")
            return new Response(null, { status: 404 });
        calls++;
        assert.equal(init.headers.get("authorization"), "Bearer configured-key");
        if (calls === 1)
            return Response.json({ detail: "secret-login-key" }, { status: 503 });
        return Response.json({ data: [{ id: "available" }] });
    };
    const hooks = await plugin.server({ client: { auth: { set: async () => { } } } }, { providers: { autocompact: { baseURL: "https://example.com/v1", key: "configured-key" } } });
    const cfg = {};
    await assert.rejects(hooks.config(cfg), /HTTP 503/);
    assert.equal(calls, 1);
    assert.deepEqual(cfg.provider.autocompact.models, {});
    const args = { auth: { type: "api", key: "configured-key" } };
    assert.equal((await hooks.provider.models({ models: {} }, args)).available.api.id, "available");
    assert.equal(calls, 2);
    assert.deepEqual(await hooks.provider.models({ models: {} }, { auth: { type: "api", key: "stale-login-key" } }), {});
    assert.equal(calls, 2);
});
test("failed startup discovery preserves registration, reports the failure reason, and rejects explicit empty models", async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    let reply = async () => Response.json({ data: [] });
    globalThis.fetch = async () => reply();
    const config = { baseURL: "https://example.com/v1", maxTurns: 3, key: "key" };
    const hooks = await plugin.server({ client: { auth: { set: async () => { } } } }, { providers: { autocompact: config } });
    const cfg = {};
    await assert.rejects(hooks.config(cfg), /至少填写一个模型/);
    assert.ok(cfg.provider.autocompact);
    // A dropped connection names its network code, never the upstream's message.
    reply = async () => { throw Object.assign(new Error("fetch failed"), { cause: Object.assign(new Error("secret host detail"), { code: "ECONNRESET" }) }); };
    await assert.rejects(hooks.provider.models({ models: {} }), (error) => {
        assert.equal(error.message, "autocompact: 获取 /models 失败（ECONNRESET），请检查上游连接或手动配置 models");
        return true;
    });
    reply = async () => new Response("<html>upstream down</html>", { status: 200 });
    await assert.rejects(hooks.provider.models({ models: {} }), /未返回有效 JSON/);
    await assert.rejects(plugin.server({}, { providers: { autocompact: { ...config, models: [] } } }), /至少填写一个模型/);
});
test("optional controls default to passthrough, responses and enabled pack; invalid booleans are rejected", async () => {
    const base = { baseURL: inputs.baseURL, key: "configured-key", models: ["test"], mode: "pack", maxTurns: 2, keepTurns: 1 };
    const result = providerSettings(base, "test"), policy = result.transportOptions.providers.test;
    assert.equal(result.protocol, "responses");
    assert.equal(policy.enablePack, true);
    assert.equal(policy.maxMessages, undefined);
    assert.equal(policy.stateful.maxRequests, undefined);
    for (const key of ["mode", "maxTurns", "keepTurns"]) {
        assert.equal(Object.hasOwn(policy, key), false);
        assert.equal(Object.hasOwn(result.config, key), false);
    }
    const zeros = providerSettings({ ...base, maxMessages: 0, maxRequests: 0, enablePack: false }, "test").transportOptions.providers.test;
    assert.equal(zeros.maxMessages, undefined);
    assert.equal(zeros.stateful.maxRequests, undefined);
    assert.equal(zeros.enablePack, false);
    assert.equal(providerSettings({ ...base, maxRequests: 1 }, "test").transportOptions.providers.test.stateful.maxRequests, 1);
    for (const enablePack of [null, 0, "false", {}])
        assert.throws(() => providerSettings({ ...base, enablePack }, "test"), /enablePack/);
});
test("image models use Images API alongside Responses models on discovery and refresh", async (t) => {
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    const data = [
        { id: "canvas", kind: "image" }, { id: "art", modalities: { output: ["image"] } },
        { id: "openai/gpt-image-2" }, { id: "vision", type: "image", output_modalities: ["text", "image"] }, { id: "gemini-flash-image" }
    ];
    globalThis.fetch = async (url) => String(url) === "https://pi.dev/api/models"
        ? Response.json({ custom: { canvas: { type: "chat", input: ["text"] } } }) : Response.json({ data });
    const config = { baseURL: inputs.baseURL, key: "image-key", icon: "/icon.svg", catalogCacheHours: 0 };
    const hooks = await plugin.server(client, { providers: { custom: config } });
    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.custom.npm, "@ai-sdk/openai");
    data.push({ id: "new-model", type: "image" });
    const models = await hooks.provider.models(cfg.provider.custom);
    for (const id of ["canvas", "art", "openai/gpt-image-2", "new-model"]) {
        assert.equal(models[id].api.npm, "@ai-sdk/openai-compatible");
        assert.deepEqual(models[id].capabilities.output, { image: true });
    }
    assert.equal(models.vision.api.npm, "@ai-sdk/openai");
    assert.deepEqual(models.vision.capabilities.output, { text: true, image: true });
    assert.equal(models["gemini-flash-image"].api.npm, "@ai-sdk/openai");
});
test("manual output overrides image ID inference; image aliases use the upstream ID", async () => {
    const models = { art: { id: "dall-e-3" }, "gpt-image-1": { modalities: { output: ["text"] } } };
    const base = { baseURL: inputs.baseURL, key: "image-key", icon: "/icon.svg", models };
    const hooks = await plugin.server(client, { providers: { mixed: base } });
    const cfg = {};
    await hooks.config(cfg);
    const declared = cfg.provider.mixed.models;
    assert.equal(declared.art.id, "dall-e-3");
    assert.deepEqual(declared.art.modalities.output, ["image"]);
    assert.equal(declared["gpt-image-1"].provider, undefined);
    assert.throws(() => providerSettings({ ...base, models: { art: { modalities: { output: "image" } } } }, "mixed"), /modalities.output/);
});
test("image edits retain multipart bytes, query and headers across Chat upstream fallback", async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-edits-"));
    const original = globalThis.fetch, seen = [];
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    globalThis.fetch = async (url, init) => {
        seen.push({ url: String(url), headers: init.headers, bytes: Buffer.from(init.body) });
        return seen.length === 1 ? new Response(null, { status: 503 }) : Response.json({ data: [{ b64_json: "AQI=" }] });
    };
    const config = { protocol: "chat", baseURL: [inputs.baseURL, "https://b.example/api/v1"], key: "edit-key",
        models: ["gpt-image-1"], stateDir, maxMessages: 1, maxRequests: 1 };
    const hooks = await plugin.server(client, { providers: { edits: config } });
    const loader = await hooks.auth.loader();
    const form = new FormData();
    form.set("model", "gpt-image-1");
    form.set("image", new Blob([Uint8Array.of(0, 255, 128, 1)], { type: "image/png" }), "input.png");
    const req = new Request(inputs.baseURL + "images/edits?version=1", { method: "POST", body: form });
    const bytes = Buffer.from(await req.clone().arrayBuffer());
    const response = await loader.fetch(req);
    assert.equal((await response.json()).data[0].b64_json, "AQI=");
    assert.deepEqual(seen.map((entry) => entry.url), [inputs.baseURL + "images/edits?version=1", "https://b.example/api/v1/images/edits?version=1"]);
    for (const entry of seen) {
        assert.equal(entry.headers.get("authorization"), "Bearer edit-key");
        assert.equal(entry.headers.get("content-type"), req.headers.get("content-type"));
        assert.deepEqual(entry.bytes, bytes);
    }
    assert.equal((await loader.fetch(inputs.baseURL + "images/generations")).status, 405);
    assert.equal((await loader.fetch(inputs.baseURL + "images/other", { method: "POST" })).status, 400);
    assert.equal(seen.length, 2);
});
test("optional alpha search registers the provider's native searches capability only when enabled", async () => {
    const base = { baseURL: inputs.baseURL, key: "configured-key", models: ["test"] };
    for (const enableAlphaSearch of [undefined, false, true]) {
        const hooks = await plugin.server(client, { providers: { test: { ...base, enableAlphaSearch } } });
        const cfg = {};
        await hooks.config(cfg);
        assert.equal(cfg.provider.test.searches, enableAlphaSearch === true);
        assert.equal(cfg.provider.test.models.test.searches, undefined, "Native tool support must not mislabel the model as a text-only search engine");
    }
    let writes = 0;
    for (const enableAlphaSearch of [null, 0, "true", {}]) {
        await assert.rejects(plugin.server({ client: { auth: { set: () => writes++ } } }, { providers: { test: { ...base, enableAlphaSearch } } }), /enableAlphaSearch/);
    }
    for (const protocol of ["chat", "anthropic"]) {
        await assert.rejects(plugin.server(client, { providers: { test: { ...base, protocol, enableAlphaSearch: true } } }), /enableAlphaSearch.*responses/);
        assert.ok(await plugin.server(client, { providers: { test: { ...base, protocol, enableAlphaSearch: false } } }));
    }
    assert.equal(writes, 0);
});
test("the registered provider loader relays native alpha search with configured credentials and headers", async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), "magpie-alpha-loader-"));
    const original = globalThis.fetch, seen = [];
    t.after(async () => { globalThis.fetch = original; await rm(stateDir, { recursive: true, force: true }); });
    const answer = '{ "encrypted_output": "opaque-native-result", "output": "result", "results": [] }';
    globalThis.fetch = async (url, init) => {
        if (init.credentials === "omit")
            return new Response(null, { status: 404 });
        seen.push({ url: String(url), init });
        return new Response(answer, { headers: { "content-type": "application/json" } });
    };
    const hooks = await plugin.server(client, { providers: { native: {
                baseURL: inputs.baseURL, key: "configured-native-key", models: ["test"], enableAlphaSearch: true, http1Only: true,
                headers: { "user-agent": "Codex TUI configured UA", "openai-project": "configured-project" }, stateDir,
            } } });
    const cfg = {};
    await hooks.config(cfg);
    assert.equal(cfg.provider.native.searches, true);
    const loader = await hooks.auth.loader();
    const raw = '{ "id":"keep-id", "model":"test", "commands":{"open":[{"ref_id":"https://example.com"}]}, "extra":true }';
    const response = await loader.fetch("https://a.example/v1/alpha/search", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer stale-key", "x-openai-actor-authorization": "gateway-only" }, body: raw,
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), answer);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://a.example/v1/alpha/search");
    assert.equal(seen[0].init.body, raw);
    assert.equal(seen[0].init.protocol, "http1.1");
    assert.equal(seen[0].init.headers.get("authorization"), "Bearer configured-native-key");
    assert.equal(seen[0].init.headers.get("user-agent"), "Codex TUI configured UA");
    assert.equal(seen[0].init.headers.get("openai-project"), "configured-project");
    assert.equal(seen[0].init.headers.get("x-openai-actor-authorization"), null);
});
