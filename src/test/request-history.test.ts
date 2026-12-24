import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FAILURE_BODY_LIMIT, FAILURE_HISTORY_MAX_RECORDS, FAILURE_READ_LIMIT, FAILURE_READ_MAX,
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

test("failure history keeps only current local day and roundtrips structured details", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-failure-history-"));
  const file = join(directory, "request-history", "requests.sqlite");
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new RequestHistoryStore(file);
  const old = new Date(2020, 0, 1, 12).getTime();
  const now = new Date();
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
  await store.close();
});

test("failure history prunes volume, truncates fields and bounds reads", async t => {
  const directory = await mkdtemp(join(tmpdir(), "provider-failure-limits-"));
  const file = join(directory, "request-history", "requests.sqlite");
  const store = new RequestHistoryStore(file);
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const now = Date.now(), huge = "x".repeat(200 * 1024);
  for (let index = 0; index < FAILURE_HISTORY_MAX_RECORDS + 5; index++) {
    const large = index === FAILURE_HISTORY_MAX_RECORDS + 4;
    await store.recordFailure("provider-a", "key-1", {
      eventId: `e-${index}`, at: now, method: "POST", url: "https://test/v1/responses", status: 502,
      contentType: "text/plain", error: "http_error", errorMessage: "failed",
      requestHeaders: { authorization: "[REDACTED]" }, requestBody: large ? huge : "small",
      responseHeaders: null, responseBody: large ? huge : "small",
    });
  }
  const bounded = await store.readFailures(now, FAILURE_READ_MAX * 10);
  assert.equal(bounded.length, FAILURE_HISTORY_MAX_RECORDS);
  assert.equal(bounded[0].eventId, `e-${FAILURE_HISTORY_MAX_RECORDS + 4}`);
  assert.equal(bounded.at(-1).eventId, "e-5");
  assert.equal(bounded[0].requestBody?.length, FAILURE_BODY_LIMIT);
  assert.equal(bounded[0].responseBody?.length, FAILURE_BODY_LIMIT);
  assert.equal((await store.readFailures(now)).length, FAILURE_READ_LIMIT);
  assert.equal((await store.readFailures(now, 0)).length, 1);
});
