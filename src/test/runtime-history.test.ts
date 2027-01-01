import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareRuntime, virtualPoolKeyId } from "../lib/provider-runtime.ts";

test("provider runtime records successful and failed requests in SQLite across runtime restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => ++upstreamCalls === 1
    ? Response.json({ id: "response-one", status: "completed", output: [] })
    : Response.json({ error: { message: "upstream failure" } }, { status: 503 });
  const options = { providers: { a: { baseURL: "https://example.test/v1", key: "fake", models: ["m"], balance: false } } };
  const start = () => prepareRuntime(options, { requestHistoryFile: file });
  const call = (runtime: ReturnType<typeof start>) => runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: [{ role: "user", content: "hello" }] }),
  }));
t.after(async () => { globalThis.fetch = previous; await rm(directory, { recursive: true, force: true }); });
  const first = start();
  const success = await call(first);
  await success.text();
  const failure = await call(first);
  await failure.text();
  const history = (await first.overview())[0].history;
  assert.equal(history.length, 1);
  assert.equal(history[0].successCount, 1);
  assert.equal(history[0].failureCount, 1);
  const details = await first.requests!();
  assert.deepEqual(details.map(row => row.success), [false, true]);
  const successful = details[1];
  assert.equal(successful.providerId, "a");
  assert.equal(successful.accountId, "key-1");
  assert.equal(successful.requestHeaders?.authorization, "[REDACTED]");
  assert.equal(JSON.parse(successful.inboundBody!).model, "m");
  assert.equal(successful.upstreamStatus, 200);
  assert.equal(successful.gatewayStatus, 200);
  assert.equal(JSON.parse(successful.responseBody!).id, "response-one");
  assert.equal(successful.gatewayBody, successful.responseBody);
  await first.retire();
  const reopened = start();
  assert.deepEqual((await reopened.overview())[0].history, history);
  assert.deepEqual(await reopened.requests!(), details);
  await reopened.retire();
});

test("Responses SSE response.failed is counted as a failed request despite HTTP 200", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-sse-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  globalThis.fetch = async () => new Response([
    frame({ type: "response.created", response: { id: "bad", status: "in_progress" } }),
    frame({ type: "response.failed", response: { id: "bad", status: "failed", error: { message: "upstream failed midstream" } } }),
  ].join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  const runtime = prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "fake", models: ["m"], balance: false } } }, { requestHistoryFile: file });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", stream: true, input: [{ role: "user", content: "hello" }] }),
  }));
  assert.equal(response.status, 200);
  await response.text();
  const history = (await runtime.overview())[0].history;
  assert.equal(history.at(-1)?.successCount, 0);
  assert.equal(history.at(-1)?.failureCount, 1);
  assert.ok((await runtime.requests!()).every(row => !row.success));
});

test("failure records retain upstream request and response details for current-day errors", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-failure-details-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  const picture = { type: "input_image", image_url: "data:image/png;base64,AAAA" };
  const input = [{ role: "user", content: [{ type: "input_text", text: "hello" }, picture] }];
  globalThis.fetch = async (_, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).input.at(-1).output, [picture]);
    return Response.json({ error: { message: "upstream said secret-key failed" } }, { status: 503 });
  };
  const runtime = prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "secret-key", models: ["m"], balance: false, enableImageReadTool: true } } }, { requestHistoryFile: file });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const request = new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer secret-key" },
    body: JSON.stringify({ model: "m", input }),
  });
  const response = await runtime.forward("a", "key-1", request);
  assert.equal(response.status, 503);
  await response.text();
  const failures = await runtime.failures!();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].providerId, "a");
  assert.equal(failures[0].accountId, "key-1");
  assert.equal(failures[0].status, 503);
  assert.equal(failures[0].method, "POST");
  assert.equal(failures[0].url, "https://example.test/v1/responses");
  assert.deepEqual(failures[0].requestHeaders, { authorization: "[REDACTED]", "content-type": "application/json" });
  const failure = failures[0];
  assert.equal(failure.inboundHeaders?.authorization, "[REDACTED]");
  assert.deepEqual(JSON.parse(failure.inboundBody!).input, input);
  assert.deepEqual(JSON.parse(failure.requestBody!).input.at(-1).output, [picture]);
  assert.equal(failure.upstreamStatus, 503);
  assert.equal(failure.gatewayStatus, 503);
  assert.equal(failure.gatewayHeaders?.["content-type"], "application/json");
  assert.equal(failure.gatewayBody, failure.responseBody);
  assert.match(failures[0].responseBody ?? "", /upstream said/);
  assert.doesNotMatch(JSON.stringify(failures), /secret-key/);
});

test("未启用 Codex 风格时，客户端 UA 和正文身份不会触发请求头补全，失败记录保留实际出站头", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-codex-failure-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  const session = "01a2b1b2-b596-7923-920f-56e149b88efc";
  const turnMetadata = JSON.stringify({
    installation_id: "installation-1", session_id: session, thread_id: session, turn_id: "turn-1",
    root_turn_id: "turn-1", window_id: `${session}:2`, window_number: 2, request_kind: "turn",
  });
  globalThis.fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("x-codex-exclude"), "custom");
    assert.equal(JSON.parse(String(init?.body)).client_metadata["x-codex-turn-metadata"], turnMetadata);
    for (const name of ["originator", "session-id", "thread-id", "x-client-request-id", "x-codex-window-id",
      "x-codex-turn-metadata", "x-codex-beta-features", "x-codex-exclude-stream-fields"]) assert.equal(headers.has(name), false, name);
    return Response.json({ error: { message: "upstream failure" } }, { status: 503 });
  };
  const runtime = prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "secret-key", models: ["m"], balance: false } } }, { requestHistoryFile: file });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST",
    headers: {
      accept: "text/event-stream", authorization: "Bearer secret-key", "content-type": "application/json",
      "x-codex-exclude": "custom", "user-agent": "codex_cli_rs/0.179.0 (Windows; x86_64) WindowsTerminal",
    },
    body: JSON.stringify({
      model: "m", stream: true, input: [{ role: "user", content: "hello" }], prompt_cache_key: session,
      client_metadata: {
        originator: "codex_cli_rs", session_id: session, thread_id: session, turn_id: "turn-1", root_turn_id: "turn-1",
        "x-codex-window-id": `${session}:2`, "x-codex-installation-id": "installation-1",
        "x-codex-turn-metadata": turnMetadata,
      },
    }),
  }));
  assert.equal(response.status, 503);
  await response.text();
  const failures = await runtime.failures!();
  assert.equal(failures.length, 1);
  const headers = failures[0].requestHeaders!;
  assert.equal(headers["x-codex-exclude"], "custom");
  assert.equal(headers["x-codex-turn-metadata"], undefined);
  assert.equal(headers["session-id"], undefined);
  assert.equal(headers.authorization, "[REDACTED]");
});

test("streaming socket resets retain the detailed network error", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-stream-reset-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  const detail = "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch().";
  globalThis.fetch = async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "response.created", response: { id: "resp_stream", status: "in_progress" } })}\n\n`));
      },
      pull(controller) {
        controller.error(Object.assign(new Error(`${detail} secret-key`), { code: "ECONNRESET" }));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const runtime = prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "secret-key", models: ["m"], balance: false } } }, { requestHistoryFile: file });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, input: [{ role: "user", content: "hello" }] }),
  }));
  assert.equal(response.status, 200);
  await assert.rejects(() => response.text());
  let failures = await runtime.failures!();
  for (let i = 0; i < 200 && !failures.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    failures = await runtime.failures!();
  }
  assert.equal(failures.length, 1);
  assert.equal(failures[0].gatewayStatus, 200);
  assert.match(failures[0].gatewayBody ?? "", /response\.created/);
  assert.equal(failures[0].error, "incomplete");
  assert.equal(failures[0].errorMessage, `ECONNRESET: ${detail} [REDACTED]`);
  assert.match(failures[0].responseBody ?? "", /response\.created/);
  assert.doesNotMatch(JSON.stringify(failures), /secret-key/);
});

test("nested fetch failures retain their detailed cause in failure records", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-runtime-nested-error-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const previous = globalThis.fetch;
  const detail = "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch().";
  globalThis.fetch = async () => {
    throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(detail), { code: "ECONNRESET" }) });
  };
  const runtime = prepareRuntime({ providers: { a: { baseURL: "https://example.test/v1", key: "fake", models: ["m"], balance: false } } }, { requestHistoryFile: file });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const response = await runtime.forward("a", "key-1", new Request("http://127.0.0.1/internal/providers/a/accounts/key-1/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "m", input: [{ role: "user", content: "hello" }] }),
  }));
  assert.equal(response.status, 502);
  await response.text();
  const failures = await runtime.failures!();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].gatewayStatus, 502);
  assert.ok(failures[0].gatewayBody);
  assert.equal(failures[0].responseHeaders, null);
  assert.equal(failures[0].responseBody, null);
  assert.equal(failures[0].error, "ECONNRESET");
  assert.equal(failures[0].errorMessage, `ECONNRESET: ${detail}`);
});

test("pool fallback records one final attribution under the selected virtual key without storing secrets", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-pool-history-"));
  const previous = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    seen.push(key);
    return key === "secret-b" ? Response.json({ id: "ok", status: "completed", output: [] }) : new Response("no", { status: 401 });
  };
  const provider = { baseURL: "https://example.test/v1", stateDir: join(directory, "sessions"), balance: false, retry: { initialDelayMs: 0 },
    key: { id: "team", keys: [{ key: "secret-a", cred: "cred-a" }, { key: "secret-b", cred: "cred-b" }] }, models: ["m"] };
  const historyFile = join(directory, "history", "requests.sqlite");
  const runtime = prepareRuntime({ providers: { pool: provider } }, { requestHistoryFile: historyFile });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const parentId = runtime.slots[0]!.accounts[0].keyId;
  const response = await runtime.forward("pool", parentId, new Request(`http://127.0.0.1/internal/providers/pool/accounts/${parentId}/v1/responses`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: "test" }),
  }));
  assert.equal(response.status, 200);
  await response.text();
  const overview = await runtime.overview();
  const first = overview.find((item) => item.keyId === virtualPoolKeyId(parentId, 0))!;
  const second = overview.find((item) => item.keyId === virtualPoolKeyId(parentId, 1))!;
  assert.equal(first.history.length, 0);
  assert.equal(second.history[0].successCount, 1);
  assert.equal(second.history[0].failureCount, 0);
  assert.deepEqual(seen, ["secret-a", "secret-b"]);
  const [successRecord] = (await runtime.requests!()).filter(row => row.success);
  assert.equal(successRecord.accountId, virtualPoolKeyId(parentId, 1));
  assert.equal(successRecord.upstreamStatus, 200);
  assert.doesNotMatch(JSON.stringify(overview), /secret-a|secret-b|cred-a|cred-b/);
  await runtime.retire();
  const reordered = prepareRuntime({ providers: { pool: { ...provider, key: { ...provider.key, keys: [...provider.key.keys].reverse() } } } }, { requestHistoryFile: historyFile });
  t.after(() => reordered.retire());
  const [attempt] = await reordered.failures!();
  assert.equal(attempt.upstreamStatus, 401);
  assert.equal(attempt.responseBody, "no");
  assert.equal(attempt.gatewayStatus, 200);
  assert.equal(JSON.parse(attempt.gatewayBody!).id, "ok");
  const after = await reordered.overview();
  assert.deepEqual(after[0].history, second.history);
  assert.deepEqual(after[1].history, []);
  await reordered.retire();
});

test("successful JSON and SSE requests retain details for all three protocols", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-success-protocols-"));
  const previous = globalThis.fetch;
  const fixtures = [
    { protocol: "responses", path: "responses", request: { input: "hello" },
      json: { id: "r", status: "completed", output: [] },
      events: [{ type: "response.created", response: { id: "r", status: "in_progress" } },
        { type: "response.completed", response: { id: "r", status: "completed", output: [] } }] },
    { protocol: "chat", path: "chat/completions", request: { messages: [{ role: "user", content: "hello" }] },
      json: { id: "c", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] },
      events: [{ id: "c", choices: [{ delta: { role: "assistant", content: "hello" }, finish_reason: "stop" }] }] },
    { protocol: "anthropic", path: "messages", request: { max_tokens: 32, messages: [{ role: "user", content: "hello" }] },
      json: { id: "a", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
      events: [{ type: "message_start", message: { id: "a", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }, { type: "message_stop" }] },
  ];
  const runtime = prepareRuntime({ providers: Object.fromEntries(fixtures.map(({ protocol }) => [protocol,
    { protocol, baseURL: "https://" + protocol + ".test/v1", key: "protocol-secret", models: ["m"], balance: false, stateDir: join(directory, protocol) }])) },
  { requestHistoryFile: join(directory, "history", "requests.sqlite") });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  let wire = "";
  globalThis.fetch = async (url, init) => {
    const fixture = fixtures.find(item => String(url).includes(item.protocol + ".test"))!;
    const stream = JSON.parse(String(init?.body)).stream;
    wire = stream ? fixture.events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") : JSON.stringify(fixture.json);
    return new Response(wire, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } });
  };
  for (const fixture of fixtures) for (const stream of [false, true]) {
    const response = await runtime.forward(fixture.protocol, "key-1", new Request("http://127.0.0.1/internal/providers/" + fixture.protocol + "/accounts/key-1/v1/" + fixture.path, {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer protocol-secret" },
      body: JSON.stringify({ model: "m", ...fixture.request, stream }),
    }));
    assert.equal(response.status, 200);
    await response.text();
    const [record] = await runtime.requests!();
    assert.equal(record.success, true, fixture.protocol + ":" + stream);
    assert.equal(record.providerId, fixture.protocol);
    assert.equal(record.responseBody, wire);
    assert.equal(record.upstreamStatus, 200);
    assert.equal(record.gatewayStatus, 200);
    assert.equal(record.inboundHeaders?.authorization, "[REDACTED]");
    assert.ok(record.gatewayBody);
  }
  assert.equal((await runtime.requests!()).length, 6);
});

test("takeover success retains the selected account and distinct upstream and gateway protocols", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-takeover-success-"));
  const previous = globalThis.fetch;
  const upstream = { id: "chat-upstream", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  globalThis.fetch = async () => Response.json(upstream);
  const runtime = prepareRuntime({ takeoverRouting: { enabled: true, provider: { id: "public-route" } }, providers: {
    a: { protocol: "chat", baseURL: "https://example.test/v1", key: "takeover-secret", models: ["m"], balance: false, stateDir: join(directory, "sessions") },
  } }, { requestHistoryFile: join(directory, "history", "requests.sqlite") });
  t.after(async () => { globalThis.fetch = previous; await runtime.retire(); await rm(directory, { recursive: true, force: true }); });
  const response = await runtime.forward("public-route", "takeover", new Request("http://127.0.0.1/internal/providers/public-route/accounts/takeover/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "m", input: "hi", stream: true }),
  }));
  const gateway = await response.text();
  const records = await runtime.requests!();
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.success, true);
  assert.equal(record.providerId, "public-route");
  assert.ok(record.accountId.startsWith("a/key-1:"));
  assert.deepEqual(JSON.parse(record.responseBody!), upstream);
  assert.equal(record.gatewayBody, gateway);
  assert.match(gateway, /response.completed/);
  assert.equal(JSON.parse(record.inboundBody!).input, "hi");
  assert.ok(Array.isArray(JSON.parse(record.requestBody!).messages));
  assert.doesNotMatch(JSON.stringify(records), /takeover-secret/);
});
