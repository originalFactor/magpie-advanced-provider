import assert from "node:assert/strict";
import { test } from "node:test";
import plugin from "../autocompact.provider.js";
import { providerUsage } from "../lib/provider-balance.js";
const client = { client: { auth: { set: async () => { } } } };
test("account pool aggregates models from all keys and supports fallback", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        if (init.credentials === "omit")
            return new Response(null, { status: 404 });
        const key = init.headers.get("authorization")?.replace("Bearer ", "");
        requests.push({ url: String(url), key });
        if (String(url).endsWith("/models")) {
            // 不同 keys 返回不同的模型列表
            if (key === "key-a") {
                return Response.json({ data: [{ id: "gpt-3.5-turbo" }, { id: "gpt-4" }] });
            }
            if (key === "key-b") {
                return Response.json({ data: [{ id: "gpt-4" }, { id: "gpt-4-turbo" }] });
            }
            return new Response(null, { status: 403 });
        }
        throw new Error(`Unexpected request ${url}`);
    };
    const options = {
        providers: {
            openai: {
                baseURL: "https://api.openai.com/v1",
                // 账号池：包含多个 keys
                key: {
                    id: "pool1",
                    name: "OpenAI Pool",
                    keys: ["key-a", "key-b"]
                }
            }
        }
    };
    const hooks = await plugin(client, options);
    const cfg = {};
    await hooks.config(cfg);
    // 验证账号池聚合了所有 keys 的 models
    const models = Object.keys(cfg.provider.openai.models);
    assert.ok(models.includes("gpt-3.5-turbo"), "应包含 key-a 的 gpt-3.5-turbo");
    assert.ok(models.includes("gpt-4"), "应包含共同的 gpt-4");
    assert.ok(models.includes("gpt-4-turbo"), "应包含 key-b 的 gpt-4-turbo");
    // 验证尝试了多个 keys（第一个成功就不会继续）
    const modelRequests = requests.filter(r => String(r.url).endsWith("/models"));
    assert.ok(modelRequests.length >= 1, "至少请求了一次 /models");
});
test("account pool with first key failing falls back to second key for models", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        if (init.credentials === "omit")
            return new Response(null, { status: 404 });
        const key = init.headers.get("authorization")?.replace("Bearer ", "");
        requests.push({ url: String(url), key });
        if (String(url).endsWith("/models")) {
            // 第一个 key 失败，第二个成功
            if (key === "key-a") {
                return new Response(null, { status: 500 });
            }
            if (key === "key-b") {
                return Response.json({ data: [{ id: "gpt-4" }] });
            }
        }
        throw new Error(`Unexpected request ${url}`);
    };
    const options = {
        providers: {
            openai: {
                baseURL: "https://api.openai.com/v1",
                key: {
                    keys: ["key-a", "key-b"]
                }
            }
        }
    };
    const hooks = await plugin(client, options);
    const cfg = {};
    await hooks.config(cfg);
    // 验证 fallback 成功
    assert.deepEqual(Object.keys(cfg.provider.openai.models), ["gpt-4"]);
    // 验证尝试了所有 keys（包括为了聚合和更新 fallback 队列的额外请求）
    const modelRequests = requests.filter(r => String(r.url).endsWith("/models"));
    // 注意：会有额外请求用于聚合所有 keys 的 models 和更新 fallback 队列
    assert.ok(modelRequests.length >= 2, "至少尝试了 2 个 keys");
    assert.ok(modelRequests.some(r => r.key === "key-a"), "尝试了 key-a");
    assert.ok(modelRequests.some(r => r.key === "key-b"), "尝试了 key-b");
});
test("multiple independent accounts each fetch their own models", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        if (init.credentials === "omit")
            return new Response(null, { status: 404 });
        const key = init.headers.get("authorization")?.replace("Bearer ", "");
        requests.push({ url: String(url), key });
        if (String(url).endsWith("/models")) {
            const models = key === "account-1-key"
                ? [{ id: "model-a" }]
                : [{ id: "model-b" }];
            return Response.json({ data: models });
        }
        throw new Error(`Unexpected request ${url}`);
    };
    const options = {
        providers: {
            service: {
                baseURL: "https://api.example.com/v1",
                // 两个独立账号
                key: [
                    { id: "account1", key: "account-1-key" },
                    { id: "account2", key: "account-2-key" }
                ]
            }
        }
    };
    const hooks = await plugin(client, options);
    const cfg = {};
    await hooks.config(cfg);
    // 首个账号的 models 进入供应商声明；第二个账号独立获取自己的 models
    assert.deepEqual(Object.keys(cfg.provider.service.models), ["model-a"]);
    const second = await hooks.provider.models({ models: cfg.provider.service.models }, { auth: { key: "account-2-key" } });
    assert.deepEqual(Object.keys(second), ["model-b"]);
    // 验证每个账号只用自己的 key
    const modelRequests = requests.filter(r => String(r.url).endsWith("/models"));
    assert.equal(modelRequests.length, 2);
    assert.equal(modelRequests[0].key, "account-1-key");
    assert.equal(modelRequests[1].key, "account-2-key");
});
test("account pool aggregates balance from all keys - openai style", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        const key = init.headers.get("authorization")?.replace("Bearer ", "");
        requests.push({ url: String(url), key });
        if (String(url).includes("subscription")) {
            // 不同 keys 返回不同的额度
            const limit = key === "key-a" ? 10 : 20;
            return Response.json({ hard_limit_usd: limit });
        }
        if (String(url).includes("usage")) {
            return Response.json({ total_usage: 0 });
        }
        throw new Error(`Unexpected request ${url}`);
    };
    const config = {
        id: "openai",
        baseURL: "https://api.openai.com/v1",
        balance: "openai",
        key: {
            keys: [
                { key: "key-a", balance_key: "key-a" },
                { key: "key-b", balance_key: "key-b" }
            ]
        }
    };
    const usage = await providerUsage(config);
    // 验证聚合了两个 keys 的余额：10 + 20 = 30
    assert.equal(usage.windows[0].balance, 30);
    assert.equal(usage.windows[0].name, "余额");
    // 验证查询了两个 keys
    const subscriptionRequests = requests.filter(r => String(r.url).includes("subscription"));
    assert.equal(subscriptionRequests.length, 2);
});
test("account pool aggregates balance from all keys - sub2api style", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        const key = init.headers.get("authorization")?.replace("Bearer ", "");
        requests.push({ url: String(url), key });
        if (String(url).endsWith("/usage")) {
            const remaining = key === "key-a" ? 5.5 : 10.3;
            return Response.json({ remaining });
        }
        throw new Error(`Unexpected request ${url}`);
    };
    const config = {
        id: "sub2api",
        baseURL: "https://api.sub2api.com/v1",
        balance: "sub2api",
        key: {
            keys: [
                { key: "key-a", balance_key: "key-a" },
                { key: "key-b", balance_key: "key-b" }
            ]
        }
    };
    const usage = await providerUsage(config);
    // 验证聚合了两个 keys 的余额：5.5 + 10.3 = 15.8
    assert.equal(usage.windows[0].balance, 15.8);
    // 验证查询了两个 keys
    assert.equal(requests.length, 2);
});
test("account pool aggregates balance from all keys - newapi style", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        const key = init.headers.get("authorization");
        const userId = init.headers.get("new-api-user");
        requests.push({ url: String(url), key, userId });
        if (String(url).includes("api/user/self")) {
            // 不同 user_id 返回不同的额度
            const quota = userId === "10" ? 1000000 : 1500000; // 返回 2 和 3
            return Response.json({ data: { quota } });
        }
        throw new Error(`Unexpected request ${url}`);
    };
    const config = {
        id: "newapi",
        baseURL: "https://api.newapi.com/v1",
        balance: "newapi",
        key: {
            keys: [
                { key: "key-a", balance_key: JSON.stringify({ key: "token-a", user_id: 10 }) },
                { key: "key-b", balance_key: JSON.stringify({ key: "token-b", user_id: 20 }) }
            ]
        }
    };
    const usage = await providerUsage(config);
    // 验证聚合了两个 keys 的余额：2 + 3 = 5
    assert.equal(usage.windows[0].balance, 5);
    // 验证查询了两个 keys
    assert.equal(requests.length, 2);
    assert.equal(requests[0].userId, "10");
    assert.equal(requests[1].userId, "20");
});
test("independent accounts have separate balance queries", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    t.after(() => { globalThis.fetch = original; });
    globalThis.fetch = async (url, init) => {
        const key = init.headers.get("authorization")?.replace("Bearer ", "");
        requests.push({ url: String(url), key });
        if (String(url).includes("subscription")) {
            return Response.json({ hard_limit_usd: 10 });
        }
        if (String(url).includes("usage")) {
            return Response.json({ total_usage: 0 });
        }
        throw new Error(`Unexpected request ${url}`);
    };
    // 两个独立账号，每个有自己的 balance_key
    const config1 = {
        id: "account1",
        baseURL: "https://api.openai.com/v1",
        balance: "openai",
        key: { key: "key-1", balance_key: "key-1" },
        credentialBindings: [{ key: "key-1", balance_key: "key-1" }]
    };
    const config2 = {
        id: "account2",
        baseURL: "https://api.openai.com/v1",
        balance: "openai",
        key: { key: "key-2", balance_key: "key-2" },
        credentialBindings: [{ key: "key-2", balance_key: "key-2" }]
    };
    const usage1 = await providerUsage(config1);
    const usage2 = await providerUsage(config2);
    // 每个账号独立查询余额
    assert.equal(usage1.windows[0].balance, 10);
    assert.equal(usage2.windows[0].balance, 10);
    // 验证每个账号只查询自己的 key
    const account1Requests = requests.filter(r => r.key === "key-1");
    const account2Requests = requests.filter(r => r.key === "key-2");
    assert.ok(account1Requests.length > 0);
    assert.ok(account2Requests.length > 0);
});
