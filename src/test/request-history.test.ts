import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FAILURE_BODY_LIMIT,
  RequestHistoryStore, REQUEST_HISTORY_BUCKET_MS, REQUEST_HISTORY_WINDOW_MS,
} from "../lib/request-history.ts";

test("request history aggregates per account and 30-minute bucket, persists, and prunes beyond 30 days", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-request-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const now = Math.floor(Date.now() / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS + 1234;
  const old = now - REQUEST_HISTORY_WINDOW_MS - REQUEST_HISTORY_BUCKET_MS;
  const store = new RequestHistoryStore(file);
  await store.record("provider-a", "account-a", true, old);
  await store.record("provider-a", "account-a", true, now - 1000);
  await store.record("provider-a", "account-a", false, now - 500);
  await store.record("provider-a", "account-a", false, now + REQUEST_HISTORY_BUCKET_MS);
  await store.record("provider-b", "account-a", true, now - 1000);
  const result = await store.read("provider-a", "account-a", now);
  assert.deepEqual(result, [{ at: Math.floor(now / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS, successCount: 1, failureCount: 1 }]);
  assert.deepEqual(await store.read("provider-a", "missing", now), []);
  await store.close();
  const reopened = new RequestHistoryStore(file);
  assert.deepEqual(await reopened.read("provider-a", "account-a", now), result);
  await reopened.close();
});

test("request details retain a rolling hour across midnight and roundtrip structured failures", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-failure-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new RequestHistoryStore(file);
  const now = new Date(Date.now() + 86_400_000);
  now.setHours(0, 30, 0, 0);
  const old = now.getTime() - 3_600_001;
  await store.recordFailure("provider-a", "key-1", { eventId: "e1", at: old, method: "POST", url: "https://old.test/v1/responses", status: 502, contentType: "text/plain", error: "http_error", errorMessage: "old", requestHeaders: null, requestBody: null, responseHeaders: null, responseBody: null });
  await store.recordFailure("provider-a", "key-1", { eventId: "e2", at: now.getTime(), method: "POST", url: "https://test/v1/responses", status: 200, contentType: "text/event-stream", error: "sse_error", errorMessage: "boom", requestHeaders: { authorization: "[REDACTED]" }, requestBody: "{\"input\":\"hello\"}", responseHeaders: { "content-type": "text/event-stream" }, responseBody: "data: boom" });
  await store.recordFailure("provider-a", "key-1", { eventId: "e2", at: now.getTime(), method: "POST", url: "https://test/v1/responses", status: 200, contentType: "text/event-stream", error: "sse_error", errorMessage: "boom", requestHeaders: null, requestBody: null, responseHeaders: null, responseBody: null });
  const records = await store.readFailures(now.getTime());
  assert.equal(records.length, 1);
  assert.equal(records[0].eventId, "e2");
  assert.equal(records[0].providerId, "provider-a");
  assert.equal(records[0].accountId, "key-1");
  assert.deepEqual(records[0].requestHeaders, { authorization: "[REDACTED]" });
  assert.equal(records[0].responseBody, "data: boom");
  assert.deepEqual(records[0].responseHeaders, { "content-type": "text/event-stream" });
  await store.recordRequest("provider-b", "key-2", { success: true, eventId: "success", at: now.getTime() - 3_600_000,
    method: "POST", url: "https://test/v1/responses", status: 200, contentType: "application/json", error: "", errorMessage: null,
    requestHeaders: null, requestBody: null, responseHeaders: null, responseBody: "ok" });
  assert.deepEqual((await store.readRequests(now.getTime())).map(row => [row.eventId, row.success]), [["e2", false], ["success", true]]);
  await store.prune(now.getTime() + 1);
  assert.deepEqual((await store.readRequests(now.getTime())).map(row => row.eventId), ["e2"]);
  await store.close();
});

test("request history keeps all records in its configured window, truncates fields and applies a shorter window on restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-failure-limits-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const store = new RequestHistoryStore(file, 2);
  let reopened: RequestHistoryStore | undefined;
  t.after(async () => { await store.close(); await reopened?.close(); await rm(directory, { recursive: true, force: true }); });
  const now = Date.now(), huge = "x".repeat(200 * 1024);
  for (let index = 0; index < 505; index++) {
    const large = index === 504;
    await store.recordFailure("provider-a", "key-1", {
      eventId: `e-${index}`, at: now - 90 * 60_000, method: "POST", url: "https://test/v1/responses", status: 502,
      contentType: "text/plain", error: "http_error", errorMessage: "failed",
      requestHeaders: { authorization: "[REDACTED]" }, requestBody: large ? huge : "small",
      responseHeaders: null, responseBody: large ? huge : "small",
    });
  }
  const bounded = await store.readRequests(now);
  assert.equal(bounded.length, 505);
  assert.equal(bounded[0].eventId, "e-504");
  assert.equal(bounded.at(-1).eventId, "e-0");
  assert.equal(bounded[0].requestBody?.length, FAILURE_BODY_LIMIT);
  assert.equal(bounded[0].responseBody?.length, FAILURE_BODY_LIMIT);
  await store.close();
  reopened = new RequestHistoryStore(file);
  assert.deepEqual(await reopened.readRequests(now), []);
});

test("idle request details are removed by the scheduled cleanup", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-history-cleanup-"));
  const file = join(directory, "history", "requests.sqlite");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const store = new RequestHistoryStore(file), observer = new RequestHistoryStore(file, 2);
  t.after(async () => { await store.close(); await observer.close(); await rm(directory, { recursive: true, force: true }); });
  await store.recordRequest("a", "key-1", { success: true, method: "POST", url: "https://test/v1/responses", status: 200,
    contentType: "application/json", error: "", errorMessage: null, requestHeaders: null, requestBody: null, responseHeaders: null, responseBody: "ok" });
  assert.equal((await observer.readRequests()).length, 1);
  t.mock.timers.tick(3_600_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await observer.readRequests()).length, 1);
  t.mock.timers.tick(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await observer.readRequests(), []);
});
