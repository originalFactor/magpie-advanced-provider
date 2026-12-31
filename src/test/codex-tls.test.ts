import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createSecureServer } from "node:http2";
import type { Http2ServerRequest, Http2ServerResponse } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCodexFetch } from "../lib/codex-fetch.ts";
import { prepareRuntime } from "../lib/provider-runtime.ts";
import { providerUsage } from "../lib/provider-balance.ts";
import { createProviderCheckin } from "../lib/provider-checkin.ts";
import { createSessionTransport } from "../lib/session-transport.ts";

const tlsFixture = {
  key: readFileSync(new URL("../../test/fixtures/tls-key.pem", import.meta.url)),
  cert: readFileSync(new URL("../../test/fixtures/tls-cert.pem", import.meta.url)),
};

async function upstream(t: test.TestContext, handler: (req: Http2ServerRequest, res: Http2ServerResponse) => void | Promise<void>) {
  const server = createSecureServer({ ...tlsFixture, allowHTTP1: true }, handler);
  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `https://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function stateDirectory(t: test.TestContext) {
  const path = await mkdtemp(join(tmpdir(), "codex-tls-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("Codex TLS 协商 HTTP/2、遵循 HTTP/1.1 设置并验证证书", async (t) => {
  const versions: string[] = [];
  const url = await upstream(t, (req, res) => {
    versions.push(req.httpVersion);
    res.setHeader("content-type", "text/event-stream");
    res.write("data: first\n\n");
    res.end("data: last\n\n");
  });
  const verified = createCodexFetch({ useCodexTls: true });
  await assert.rejects(async () => verified.fetch(url));
  await verified.close();
  for (const http1Only of [false, true]) {
    const client = createCodexFetch({ useCodexTls: true, http1Only, rejectUnauthorized: false });
    try {
      const response = await client.fetch(url);
      assert.ok(response instanceof Response);
      assert.equal(response.url, url + "/");
      assert.equal(await response.text(), "data: first\n\ndata: last\n\n");
    } finally {
      await client.close();
    }
  }
  assert.deepEqual(versions, ["2.0", "1.1"]);
});

test("Codex TLS 流式响应可取消，关闭一个连接池后其他连接池继续工作", async (t) => {
  const url = await upstream(t, (req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write("data: first\n\n");
    if (req.url !== "/stream") res.end();
  });
  const first = createCodexFetch({ useCodexTls: true, rejectUnauthorized: false });
  const second = createCodexFetch({ useCodexTls: true, rejectUnauthorized: false });
  try {
    try {
      const controller = new AbortController();
      const response = await first.fetch(url + "/stream", { signal: controller.signal });
      const reader = response.body!.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
      controller.abort();
      await assert.rejects(reader.read());
    } finally {
      await first.close();
    }
    assert.equal(await (await second.fetch(url)).text(), "data: first\n\n");
  } finally {
    await second.close();
  }
});

test("Codex TLS 模型发现覆盖池内密钥，推理保留密钥回退和认证", async (t) => {
  const requests: [string, string | undefined][] = [];
  const url = await upstream(t, async (req, res) => {
    const key = req.headers.authorization;
    requests.push([req.url!, key]);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: key === "Bearer key-a" ? "model-a" : "model-b" }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(JSON.parse(Buffer.concat(chunks).toString()).model, "model-a");
    assert.equal(req.headers["openai-beta"], undefined);
    if (key === "Bearer key-a") { res.statusCode = 503; res.end("{}"); return; }
    res.end(JSON.stringify({ id: "done", status: "completed", output: [] }));
  });
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => String(input) === "https://pi.dev/api/models" ? Promise.resolve(Response.json({})) : original(input, init);
  t.after(() => { globalThis.fetch = original; });
  const runtime = prepareRuntime({ defaultTemplate: { useCodexTls: true }, providers: { p: {
    baseURL: url + "/v1", key: { keys: ["key-a", "key-b"] }, rejectUnauthorized: false, useCodexHeaders: true,
    stateDir: await stateDirectory(t), retry: { initialDelayMs: 0 },
  } } });
  try {
    const models = await runtime.models("p", "key-1", new AbortController().signal);
    assert.deepEqual(Object.keys(models), ["model-a", "model-b"]);
    const response = await runtime.forward("p", "key-1", new Request("http://127.0.0.1/internal/providers/p/accounts/key-1/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "model-a", input: "hi" }),
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, "done");
  } finally {
    await runtime.retire();
  }
  assert.deepEqual(requests, [["/v1/models", "Bearer key-a"], ["/v1/models", "Bearer key-b"],
    ["/v1/responses", "Bearer key-a"], ["/v1/responses", "Bearer key-b"]]);
});

test("摘要使用目标供应商的 Codex TLS，源供应商沿用自己的传输", async (t) => {
  let summaries = 0, inferences = 0;
  const url = await upstream(t, async (req, res) => {
    summaries++;
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer summary-key");
    for await (const _ of req) {}
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "summary" } }] }));
  });
  const transport = await createSessionTransport({ providers: { p: { protocol: "responses", compactionMode: "model",
    maxMessages: 4, maxRetainedRatio: 0.25, summary: { provider: "helper" },
    stateful: { enabled: true, url: "https://source.test/v1/responses" },
  } } }, { stateDir: await stateDirectory(t), summaryProviders: { helper: {
    baseURL: url + "/v1", protocol: "chat", key: "summary-key", models: ["summary-model"], useCodexTls: true, rejectUnauthorized: false,
  } }, fetchImpl: async (target, init) => {
    inferences++;
    assert.equal(String(target), "https://source.test/v1/responses");
    assert.match(init!.body as string, /summary/);
    return Response.json({ id: "source-done", status: "completed", output: [] });
  } });
  try {
    const response = await transport.fetch("p", "https://source.test/v1/responses", { method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer source-key" }, body: JSON.stringify({ model: "m", input: [
        { role: "user", content: "first" }, { role: "assistant", content: "first reply" },
        { role: "user", content: "second" }, { role: "assistant", content: "second reply" },
        { role: "user", content: "current" },
      ] }),
    });
    assert.equal(response.status, 200, await response.text());
  } finally {
    await transport.close();
  }
  assert.equal(summaries, 1);
  assert.equal(inferences, 1);
});

test("Codex TLS 覆盖余额、WAF 传输和自定义签到 ctx.fetch", async (t) => {
  const requests: [string, string | undefined][] = [];
  const url = await upstream(t, (req, res) => {
    requests.push([req.url!, req.headers.authorization]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { quota: 500000 } }));
  });
  for (const balanceUseWafer of [false, true]) {
    const usage = await providerUsage({ id: "p", baseURL: url + "/v1", key: { key: "inference-key", balance_key: "balance-key" },
      balance: "newapi", useCodexTls: true, rejectUnauthorized: false, balanceUseWafer });
    assert.equal(usage.error, undefined);
    assert.equal(usage.windows[0].balance, 1);
  }
  const checkin = createProviderCheckin({ id: "p", baseURL: url + "/v1", key: "checkin-key", useCodexTls: true, rejectUnauthorized: false,
    checkin: { type: "code", source: "const response = await ctx.fetch('checkin', {headers: ctx.headers}); return {outcome: response.ok ? 'done' : 'failed'};" } });
  assert.equal((await checkin()).outcome, "done");
  assert.deepEqual(requests, [["/api/user/self", "balance-key"], ["/api/user/self", "balance-key"], ["/v1/checkin", "Bearer checkin-key"]]);
});
