import assert from "node:assert/strict";
import test from "node:test";
import plugin, { Provider02 } from "../autocompact.provider.js";
import { providerUsage } from "../lib/provider-balance.js";
import { providerSettings } from "../lib/provider-config.js";
const client = { client: { auth: { set: async () => { } } } };
const code = { type: "code", source: 'return { outcome: "done" };' };
function options() {
    return { providers: { partial: {
                baseURL: "https://partial.example/v1",
                models: { test: {} },
                checkin: code,
                key: [
                    { key: "with-credentials", cred: "checkin-credential", balance_key: "balance-credential" },
                    { key: "without-credentials" },
                ],
            } } };
}
test("accounts without cred or balance_key fall back to the API key for balance", async (t) => {
    const requests = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        requests.push([path, init.headers.get("authorization")]);
        return Response.json(path.endsWith("subscription") ? { hard_limit_usd: 10 } : { total_usage: 100 });
    };
    t.after(() => { globalThis.fetch = original; });
    const first = await plugin(client, options());
    assert.deepEqual(await Provider02(client, options()), {});
    assert.equal(typeof first.auth.checkin, "function");
    assert.equal(typeof first.auth.usage, "function");
    const bare = async () => ({ type: "api", key: "without-credentials" });
    assert.deepEqual(await first.auth.checkin(bare), { outcome: "ineligible", message: "此账号未配置签到凭据" });
    assert.deepEqual(await first.auth.usage(bare), { windows: [{ name: "余额", balance: 9, aside: true }] });
    assert.deepEqual(requests, [
        ["/v1/dashboard/billing/subscription", "Bearer without-credentials"],
        ["/v1/dashboard/billing/usage", "Bearer without-credentials"],
    ]);
    requests.length = 0;
    const withCredentials = async () => ({ type: "api", key: "with-credentials" });
    assert.deepEqual(await first.auth.usage(withCredentials), { windows: [{ name: "余额", balance: 9, aside: true }] });
    assert.deepEqual(requests, [
        ["/v1/dashboard/billing/subscription", "Bearer balance-credential"],
        ["/v1/dashboard/billing/usage", "Bearer balance-credential"],
    ]);
});
test("a preset with an unconfigured account credential is valid but inactive", async () => {
    const config = { id: "partial", baseURL: "https://partial.example/v1", key: "model-key",
        models: { test: {} }, checkin: { type: "preset", preset: "xingchi" } };
    assert.doesNotThrow(() => providerSettings(config, config.id));
    const hooks = await plugin(client, { providers: { partial: config } });
    assert.equal(hooks.auth.checkin, undefined);
});
test("NewAPI without balance_key stays idle and never sends the API key to site APIs", async (t) => {
    let requests = 0;
    const original = globalThis.fetch;
    globalThis.fetch = async () => { requests++; throw new Error("NewAPI must not use model keys"); };
    t.after(() => { globalThis.fetch = original; });
    const config = { id: "partial", baseURL: "https://partial.example/v1", key: "model-key", models: { test: {} }, balance: "newapi" };
    const hooks = await plugin(client, { providers: { partial: config } });
    assert.equal(hooks.auth.usage, undefined);
    assert.deepEqual(await providerUsage(config), { windows: [] });
    assert.equal(requests, 0);
});
