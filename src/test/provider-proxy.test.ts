import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createSecureServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProxyResolver, proxyFor, type ProxyConfig } from "../lib/provider-proxy.ts";
import { providerSettings } from "../lib/provider-config.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";
import { createCodexFetch } from "../lib/codex-fetch.ts";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import { providerUsage } from "../lib/provider-balance.ts";
import { createSessionTransport } from "../lib/session-transport.ts";
import { mockHttpProxy } from "./proxy-fixture.ts";

async function directory(t: test.TestContext) {
  const path = await mkdtemp(join(tmpdir(), "provider-proxy-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("代理配置在供应商边界校验，错误信息隐藏代理凭据", () => {
  const base = { baseURL: "https://provider.test/v1", key: "key" };
  for (const mode of ["direct", "system", "magpie", "custom"] as const) {
    const proxy = { mode, url: "http://user:password@localhost:7890" };
    assert.deepEqual(providerSettings({ ...base, proxy }, "p").transportOptions.providers.p.proxy, proxy);
  }
  for (const proxy of [null, false, "direct", [], { mode: "socks" }, { mode: "custom" },
    ...["socks5://user:secret@host", "http://user:secret@host/path", "http://host:0", "http://host?token=secret", "http://%zz:secret@host"].map(url => ({ mode: "custom", url }))]) {
    assert.throws(() => providerSettings({ ...base, proxy }, "p"), error => {
      assert.doesNotMatch(String(error), /secret|password|%zz/);
      return true;
    });
  }
});

test("直连、自定义、系统与 Magpie 代理分别解析，系统遵循协议与绕过规则", async () => {
  const target = new URL("https://api.example.test/v1");
  const env = { HTTPS_PROXY: "http://secure:7890", HTTP_PROXY: "http://plain:7891", NO_PROXY: ".internal.test,localhost:80,[::1]:443,192.168.*" };
  const system = createProxyResolver({ mode: "system" }, { env });
  assert.equal((await system(target))?.host, "secure:7890");
  assert.equal((await system(new URL("ws://api.example.test")))?.host, "plain:7891");
  for (const url of ["https://api.internal.test", "http://localhost", "https://[::1]", "https://192.168.1.1"]) assert.equal(await system(new URL(url)), undefined);
  assert.equal((await system(new URL("https://localhost")))?.host, "secure:7890");
  assert.equal(proxyFor(target, { ALL_PROXY: "all:7892" })?.host, "all:7892");
  const direct = createProxyResolver({ mode: "direct" }, { env, system: async () => { throw new Error(); } });
  assert.equal(await direct(target), undefined);
  const custom = createProxyResolver({ mode: "custom", url: "http://custom:7893" }, { env });
  assert.equal((await custom(new URL("https://api.internal.test")))?.host, "custom:7893");
  const os = createProxyResolver(undefined, { env: {}, system: async () => ({ https: "os:7894", bypass: "<local>" }) });
  assert.equal((await os(target))?.host, "os:7894");
  assert.equal(await os(new URL("https://intranet")), undefined);
  let address: unknown = "http://magpie:7895";
  const magpie = createProxyResolver({ mode: "magpie" }, { env, magpie: async () => address });
  assert.equal((await magpie(new URL("https://api.internal.test")))?.host, "magpie:7895");
  address = "";
  assert.equal((await magpie(target))?.host, "secure:7890");
  address = {};
  await assert.rejects(magpie(target), /Magpie 代理设置无效/);
});

test("Magpie 模式读取隔离的设置文件并响应设置变更", async t => {
  const path = await directory(t);
  await mkdir(join(path, "magpie"));
  const file = join(path, "magpie", "settings.json");
  const resolve = createProxyResolver({ mode: "magpie" }, { env: { XDG_CONFIG_HOME: path }, system: async () => ({}) });
  const target = new URL("https://upstream.test");
  assert.equal(await resolve(target), undefined);
  await writeFile(file, JSON.stringify({ proxy: "http://first:7890" }));
  assert.equal((await resolve(target))?.host, "first:7890");
  await writeFile(file, JSON.stringify({ proxy: "http://second:7891" }));
  assert.equal((await resolve(target))?.host, "second:7891");
  await writeFile(file, "{");
  await assert.rejects(resolve(target), /读取 Magpie 代理设置失败/);
});

for (const useCodexTls of [false, true]) test(`自定义代理覆盖模型发现、密钥回退、余额和签到（Codex TLS：${useCodexTls}）`, async t => {
  const proxy = await mockHttpProxy(t);
  const savedBypass = process.env.NO_PROXY;
  process.env.NO_PROXY = "*";
  t.after(() => { if (savedBypass === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = savedBypass; });
  const observed: [string, string | undefined][] = [];
  const usedProxy: boolean[] = [];
  const upstream = createSecureServer({ allowHTTP1: true,
    key: readFileSync(new URL("../../test/fixtures/tls-key.pem", import.meta.url)),
    cert: readFileSync(new URL("../../test/fixtures/tls-cert.pem", import.meta.url)),
  }, (req, res) => {
    observed.push([req.url!, req.headers.authorization]);
    usedProxy.push(proxy.upstreamPorts.has(req.socket.remotePort!));
    assert.equal(req.headers["proxy-authorization"], undefined);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") res.end(JSON.stringify({ data: [{ id: "m" }] }));
    else if (req.url === "/api/user/self") res.end(JSON.stringify({ data: { quota: 500000 } }));
    else if (req.headers.authorization === "Bearer bad") { res.statusCode = 503; res.end("{}"); }
    else res.end(JSON.stringify({ id: "done", status: "completed", output: [] }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => upstream.close());
  const baseURL = `https://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  const options = { proxy: { mode: "custom", url: proxy.url.replace("http://", "http://proxy-user:proxy-password@") } as ProxyConfig,
    baseURL, useCodexTls, rejectUnauthorized: false };
  const networkFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    String(input) === "https://pi.dev/api/models" ? Promise.resolve(Response.json({})) : networkFetch(input, init));
  const runtime = prepareRuntime({ providers: { p: { ...options, key: { keys: ["bad", "good"] }, stateDir: await directory(t), retry: { initialDelayMs: 0 } } } });
  try {
    assert.deepEqual(Object.keys(await runtime.models("p", "key-1", new AbortController().signal)), ["m"]);
    const response = await runtime.forward("p", "key-1", new Request("http://127.0.0.1/internal/providers/p/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: "hi" }),
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, "done");
  } finally { await runtime.retire(); }
  for (const balanceUseWafer of [false, true]) {
    const usage = await providerUsage({ ...options, id: "p", key: { key: "inference", balance_key: "balance" }, balance: "newapi", balanceUseWafer });
    assert.equal(usage.error, undefined);
    assert.equal(usage.windows[0].balance, 1);
  }
  const checkin = createProviderCheckin({ ...options, id: "p", key: "checkin", checkin: { type: "code",
    source: "const r = await ctx.fetch('checkin', {headers: ctx.headers}); return {outcome: r.ok ? 'done' : 'failed'};" } });
  assert.equal((await checkin()).outcome, "done");
  assert.deepEqual(observed, [["/v1/models", "Bearer bad"], ["/v1/models", "Bearer good"],
    ["/v1/responses", "Bearer bad"], ["/v1/responses", "Bearer good"],
    ["/api/user/self", "balance"], ["/api/user/self", "balance"], ["/v1/checkin", "Bearer checkin"]]);
  assert.ok(usedProxy.length > 0 && usedProxy.every(Boolean));
  assert.ok(proxy.tunnels.every(tunnel => tunnel.auth === "Basic " + Buffer.from("proxy-user:proxy-password").toString("base64")));
});

test("直连绕过环境代理，同一上游的供应商使用独立代理", async t => {
  const first = await mockHttpProxy(t), second = await mockHttpProxy(t);
  const upstream = createServer((_, res) => res.end("ok"));
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const url = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const saved = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = first.url;
  t.after(() => { if (saved === undefined) delete process.env.HTTP_PROXY; else process.env.HTTP_PROXY = saved; });
  for (const proxy of [{ mode: "direct" }, { mode: "custom", url: first.url }, { mode: "custom", url: second.url }] as ProxyConfig[]) {
    const client = createCodexFetch({ proxy });
    try { assert.equal(await (await client.fetch(url)).text(), "ok"); } finally { await client.close(); }
  }
  assert.equal(first.tunnels.length, 1);
  assert.equal(second.tunnels.length, 1);
});

test("阿里云验证码的辅助脚本请求沿用供应商代理和直连选择", async t => {
  const proxy = await mockHttpProxy(t);
  const paths: string[] = [];
  const upstream = createServer((req, res) => {
    paths.push(req.url!);
    if (req.url === "/waf.js") { res.statusCode = 404; res.end(); return; }
    res.setHeader("content-type", "text/html");
    res.end('<meta name="aliyun_waf_aa" content="aa"><meta name="aliyun_waf_bb" content="bb">'
      + '<script src="/waf.js"></script><textarea id="aliyun_waf_fa9faf9f45">payload</textarea>'
      + '<textarea id="renderData">var requestInfo = {"sceneId":"scene","token":"token","traceid":"trace","type":"POST"};</textarea>');
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const saved = { HTTP_PROXY: process.env.HTTP_PROXY, NO_PROXY: process.env.NO_PROXY };
  process.env.HTTP_PROXY = proxy.url;
  process.env.NO_PROXY = "*";
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const baseURL = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`;
  for (const mode of ["custom", "direct"] as const) {
    process.env.NO_PROXY = mode === "custom" ? "*" : "";
    const before = proxy.tunnels.length;
    const checkin = createProviderCheckin({ id: "p", key: "key", baseURL, proxy: { mode, url: proxy.url },
      checkin: { type: "code", source: "await ctx.fetch('checkin'); return {outcome:'done'};" } });
    assert.equal((await checkin()).outcome, "done");
    assert.deepEqual(paths.splice(0), ["/v1/checkin", "/waf.js"]);
    assert.equal(proxy.tunnels.length - before, mode === "custom" ? 2 : 0);
  }
});

test("跨供应商摘要使用目标代理，原供应商继续直连", async t => {
  const proxy = await mockHttpProxy(t);
  let summaries = 0;
  const upstream = createServer((_, res) => {
    summaries++;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary" } }] }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const transport = await createSessionTransport({ providers: { p: { protocol: "responses", proxy: { mode: "direct" }, compactionMode: "model",
    maxMessages: 4, maxRetainedRatio: 0.25, summary: { provider: "helper" }, stateful: { enabled: true, url: "https://source.test/v1/responses" },
  } } }, { stateDir: await directory(t), summaryProviders: { helper: {
    baseURL: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, protocol: "chat", key: "summary", models: ["m"],
    proxy: { mode: "custom", url: proxy.url }, useCodexTls: true,
  } }, fetchImpl: async input => {
    assert.equal(String(input), "https://source.test/v1/responses");
    return Response.json({ id: "done", status: "completed", output: [] });
  } });
  try {
    const response = await transport.fetch("p", "https://source.test/v1/responses", { method: "POST",
      headers: { authorization: "Bearer source", "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: [
        { role: "user", content: "first" }, { role: "assistant", content: "reply" },
        { role: "user", content: "second" }, { role: "assistant", content: "reply" }, { role: "user", content: "current" },
      ] }),
    });
    assert.equal(response.status, 200, await response.text());
  } finally { await transport.close(); }
  assert.equal(summaries, 1);
  assert.equal(proxy.tunnels.length, 1);
});
