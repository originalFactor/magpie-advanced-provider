import { FAILURE_BODY_LIMIT, failureTrace } from "./failure-trace.ts";
export { FAILURE_BODY_LIMIT } from "./failure-trace.ts";
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ensurePrivateDirectory, initializePrivateFile, securePrivateFile } from "./private-files.ts";

export const REQUEST_HISTORY_BUCKET_MS = 30 * 60 * 1000;
export const REQUEST_HISTORY_BUCKETS = 30 * 24 * 60 / 30;
export const REQUEST_HISTORY_WINDOW_MS = REQUEST_HISTORY_BUCKETS * REQUEST_HISTORY_BUCKET_MS;
export const FAILURE_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const FAILURE_HISTORY_MAX_RECORDS = 500;
export const FAILURE_HISTORY_MAX_BYTES = 32 * 1024 * 1024;
export const FAILURE_READ_LIMIT = 100;
export const FAILURE_READ_MAX = 500;

export function failureHistoryDayStart(at = Date.now()) {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}
export function firstRetainedFailureDay(at = Date.now()) {
  return failureHistoryDayStart(at);
}

function firstRetainedBucket(at: number) {
  return Math.floor(at / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS - (REQUEST_HISTORY_BUCKETS - 1) * REQUEST_HISTORY_BUCKET_MS;
}

type SqlParameter = string | number | null | Uint8Array;
type SqlStatement = { run(...params: SqlParameter[]): unknown; all(...params: SqlParameter[]): unknown[] };
type SqlDatabase = Pick<DatabaseSync, "exec" | "close"> & { query?: (sql: string) => SqlStatement; prepare?: (sql: string) => SqlStatement };
type SqlDatabaseConstructor = new (file: string) => SqlDatabase;
let databaseClass: Promise<SqlDatabaseConstructor> | undefined;

async function openDatabase(file: string): Promise<SqlDatabase> {
  databaseClass ??= (async () => {
    if (globalThis.Bun) return (await import("bun:sqlite")).Database as unknown as SqlDatabaseConstructor;
    return (await import("node:sqlite")).DatabaseSync as unknown as SqlDatabaseConstructor;
  })();
  const Database = await databaseClass;
  try {
    const handle = await open(file, "wx", 0o600);
    await handle.close();
    await initializePrivateFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await securePrivateFile(file);
  }
  return new Database(file);
}

function statement(db: SqlDatabase, sql: string): SqlStatement {
  if (db.query) return db.query(sql);
  if (db.prepare) return db.prepare(sql);
  throw new Error("SQLite statements are unavailable");
}

function pruneFailures(db: SqlDatabase) {
  statement(db, "DELETE FROM request_failures WHERE id IN (SELECT id FROM request_failures ORDER BY failed_at DESC, id DESC LIMIT -1 OFFSET ?)")
    .run(FAILURE_HISTORY_MAX_RECORDS);
  statement(db, "DELETE FROM request_failures WHERE id IN (SELECT id FROM (SELECT id, SUM(COALESCE(length(inbound_headers), 0) + COALESCE(length(inbound_body), 0) + COALESCE(length(gateway_headers), 0) + COALESCE(length(gateway_body), 0) + COALESCE(length(request_headers), 0) + COALESCE(length(request_body), 0) + COALESCE(length(response_headers), 0) + COALESCE(length(response_body), 0)) OVER (ORDER BY failed_at DESC, id DESC) AS retained FROM request_failures) WHERE retained > ?)")
    .run(FAILURE_HISTORY_MAX_BYTES);
}

export interface RequestHistoryBucket { at: number; successCount: number; failureCount: number }

export interface FailureHistoryRecord {
  id: number;
  eventId: string;
  providerId: string;
  accountId: string;
  at: number;
  method: string;
  url: string;
  status: number | null;
  contentType: string | null;
  error: string;
  errorMessage: string | null;
  inboundHeaders?: Record<string, string> | null;
  inboundBody?: string | null;
  gatewayStatus?: number | null;
  gatewayHeaders?: Record<string, string> | null;
  gatewayBody?: string | null;
  outboundUrl?: string | null;
  upstreamStatus?: number | null;
  requestHeaders: Record<string, string> | null;
  requestBody: string | null;
  responseHeaders: Record<string, string> | null;
  responseBody: string | null;
}

/** Private, bounded request-count and current-day upstream failure history. */
export class RequestHistoryStore {
  readonly file: string;
  #database?: Promise<SqlDatabase>;
  constructor(file: string) { this.file = resolve(file); }

  async #db(): Promise<SqlDatabase> {
    if (!this.#database) this.#database = (async () => {
      await ensurePrivateDirectory(dirname(this.file));
      const db = await openDatabase(this.file);
      db.exec("PRAGMA busy_timeout = 5000");
      // Keep the SQLite page cache small and map DB pages through the OS so
      // retained diagnostics stay disk-backed instead of growing the JS heap.
      db.exec("PRAGMA cache_size = -4096");
      db.exec("PRAGMA mmap_size = 268435456");
      db.exec("CREATE TABLE IF NOT EXISTS request_history (provider_id TEXT NOT NULL, account_id TEXT NOT NULL, bucket_start INTEGER NOT NULL, success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0), failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0), PRIMARY KEY (provider_id, account_id, bucket_start)) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS request_history_bucket_idx ON request_history (bucket_start);");
      db.exec("CREATE TABLE IF NOT EXISTS request_failures (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT, provider_id TEXT NOT NULL, account_id TEXT NOT NULL, failed_at INTEGER NOT NULL, method TEXT NOT NULL, url TEXT NOT NULL, status INTEGER, content_type TEXT, error TEXT NOT NULL, error_message TEXT, request_headers BLOB, request_body BLOB, response_headers BLOB, response_body BLOB); CREATE INDEX IF NOT EXISTS request_failures_failed_at_idx ON request_failures (failed_at);");
      db.exec("CREATE TABLE IF NOT EXISTS provider_cache (identity TEXT PRIMARY KEY, saved_at INTEGER NOT NULL, payload TEXT NOT NULL) WITHOUT ROWID");
      const columns = statement(db, "PRAGMA table_info(request_failures)").all() as { name?: unknown }[];
      for (const [name, type] of Object.entries({ trace_id: "TEXT", inbound_headers: "BLOB", inbound_body: "BLOB",
        gateway_status: "INTEGER", gateway_headers: "BLOB", gateway_body: "BLOB", outbound_url: "TEXT", upstream_status: "INTEGER" })) {
        if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE request_failures ADD COLUMN ${name} ${type}`);
      }
      if (!columns.some((column) => column.name === "event_id")) {
        db.exec("ALTER TABLE request_failures ADD COLUMN event_id TEXT");
        statement(db, "UPDATE request_failures SET event_id = 'legacy-' || id WHERE event_id IS NULL").run();
      }
      statement(db, "UPDATE request_failures SET event_id = 'legacy-' || id WHERE event_id IS NULL").run();
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS request_failures_event_idx ON request_failures (event_id)");
      statement(db, "DELETE FROM request_history WHERE bucket_start < ?").run(firstRetainedBucket(Date.now()));
      statement(db, "DELETE FROM request_failures WHERE failed_at < ?").run(firstRetainedFailureDay(Date.now()));
      pruneFailures(db);
      return db;
    })().catch((error) => { this.#database = undefined; throw error; });
    return this.#database;
  }

  async readCache(identity: string) {
    const db = await this.#db();
    const [row] = statement(db, "SELECT saved_at, payload FROM provider_cache WHERE identity = ?").all(identity) as
      { saved_at: number; payload: string }[];
    if (!row || !Number.isSafeInteger(row.saved_at) || row.saved_at < 0 || row.saved_at > Date.now()) return;
    return { savedAt: row.saved_at, value: JSON.parse(row.payload) as unknown };
  }

  async writeCache(identity: string, savedAt: number, value: unknown) {
    const db = await this.#db();
    statement(db, "INSERT INTO provider_cache (identity, saved_at, payload) VALUES (?, ?, ?) " +
      "ON CONFLICT(identity) DO UPDATE SET saved_at = excluded.saved_at, payload = excluded.payload " +
      "WHERE excluded.saved_at >= provider_cache.saved_at").run(identity, savedAt, JSON.stringify(value));
  }

  async record(providerId: string, accountId: string, ok: boolean, at = Date.now()): Promise<void> {
    const bucket = Math.floor(at / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS;
    const db = await this.#db();
    statement(db, "INSERT INTO request_history (provider_id, account_id, bucket_start, success_count, failure_count) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider_id, account_id, bucket_start) DO UPDATE SET success_count = success_count + excluded.success_count, failure_count = failure_count + excluded.failure_count")
      .run(providerId, accountId, bucket, ok ? 1 : 0, ok ? 0 : 1);
    statement(db, "DELETE FROM request_history WHERE bucket_start < ?").run(firstRetainedBucket(at));
  }

  async recordFailure(providerId: string, accountId: string, failure: Omit<FailureHistoryRecord, "id" | "at" | "eventId" | "providerId" | "accountId"> & { at?: number; eventId?: string }): Promise<void> {
    const trace = failureTrace.getStore();
    const outbound = trace?.outbound, upstream = trace?.upstream;
    if (trace) trace.failed = true;
    const at = failure.at ?? Date.now(), db = await this.#db();
    statement(db, "DELETE FROM request_failures WHERE failed_at < ?").run(firstRetainedFailureDay(at));
    statement(db, `INSERT OR IGNORE INTO request_failures
      (event_id, provider_id, account_id, failed_at, method, url, status, content_type, error, error_message,
       request_headers, request_body, response_headers, response_body, trace_id, inbound_headers, inbound_body,
       gateway_status, gateway_headers, gateway_body, outbound_url, upstream_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(failure.eventId ?? randomUUID(), providerId, accountId, at, failure.method, trace?.text(failure.url) ?? failure.url,
        failure.status, failure.contentType, failure.error, trace ? trace.text(failure.errorMessage) : failure.errorMessage,
        storedJson(trace ? trace.headers(outbound?.headers ?? null) : failure.requestHeaders),
        storedText(trace ? trace.text(outbound?.body ?? null) : failure.requestBody),
        storedJson(trace ? trace.headers(upstream?.headers ?? null) : failure.responseHeaders),
        storedText(trace ? upstream ? trace.text(failure.responseBody) : null : failure.responseBody),
        trace?.id ?? null, storedJson(trace ? trace.headers(trace.inbound) : failure.inboundHeaders ?? null),
        storedText(trace ? trace.text(trace.input) : failure.inboundBody ?? null),
        failure.gatewayStatus ?? null, storedJson(failure.gatewayHeaders ?? null), storedText(failure.gatewayBody ?? null),
        trace ? trace.text(outbound?.url ?? null) : failure.outboundUrl ?? null,
        trace ? upstream?.status ?? null : failure.upstreamStatus ?? failure.status);
    pruneFailures(db);
  }

  async completeGateway(traceId: string, status: number, headers: Record<string, string>, body: string | null) {
    const db = await this.#db();
    statement(db, "UPDATE request_failures SET gateway_status = ?, gateway_headers = ?, gateway_body = ? WHERE trace_id = ?")
      .run(status, storedJson(headers), storedText(body), traceId);
    pruneFailures(db);
  }

  async read(providerId: string, accountId: string, now = Date.now()): Promise<RequestHistoryBucket[]> {
    const db = await this.#db();
    const firstBucket = firstRetainedBucket(now);
    statement(db, "DELETE FROM request_history WHERE bucket_start < ?").run(firstBucket);
    const currentBucketEnd = Math.floor(now / REQUEST_HISTORY_BUCKET_MS) * REQUEST_HISTORY_BUCKET_MS + REQUEST_HISTORY_BUCKET_MS;
    return statement(db, "SELECT bucket_start AS at, success_count AS successCount, failure_count AS failureCount FROM request_history WHERE provider_id = ? AND account_id = ? AND bucket_start >= ? AND bucket_start < ? ORDER BY bucket_start")
      .all(providerId, accountId, firstBucket, currentBucketEnd).map((row) => {
        const bucket = row as RequestHistoryBucket;
        return { at: bucket.at, successCount: bucket.successCount, failureCount: bucket.failureCount };
      });
  }

  async readFailures(now = Date.now(), limit = FAILURE_READ_LIMIT): Promise<FailureHistoryRecord[]> {
    const db = await this.#db(), since = firstRetainedFailureDay(now);
    statement(db, "DELETE FROM request_failures WHERE failed_at < ?").run(since);
    const boundedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(FAILURE_READ_MAX, Math.floor(limit))) : FAILURE_READ_LIMIT;
    return statement(db, "SELECT id, event_id AS eventId, provider_id AS providerId, account_id AS accountId, failed_at AS at, method, url, status, content_type AS contentType, error, error_message AS errorMessage, inbound_headers AS inboundHeaders, inbound_body AS inboundBody, gateway_status AS gatewayStatus, gateway_headers AS gatewayHeaders, gateway_body AS gatewayBody, outbound_url AS outboundUrl, upstream_status AS upstreamStatus, request_headers AS requestHeaders, request_body AS requestBody, response_headers AS responseHeaders, response_body AS responseBody FROM request_failures WHERE failed_at >= ? ORDER BY failed_at DESC, id DESC LIMIT ?")
      .all(since, boundedLimit).map((row) => {
        const value = row as Record<string, unknown>;
        return { id: value.id as number, eventId: value.eventId as string, providerId: value.providerId as string, accountId: value.accountId as string, at: value.at as number,
          method: value.method as string, url: value.url as string, status: value.status as number | null, contentType: value.contentType as string | null,
          error: value.error as string, errorMessage: value.errorMessage as string | null,
          inboundHeaders: readJsonRecord(value.inboundHeaders), inboundBody: readTextValue(value.inboundBody),
          gatewayStatus: value.gatewayStatus as number | null, gatewayHeaders: readJsonRecord(value.gatewayHeaders),
          gatewayBody: readTextValue(value.gatewayBody), outboundUrl: readTextValue(value.outboundUrl), upstreamStatus: value.upstreamStatus as number | null,
          requestHeaders: readJsonRecord(value.requestHeaders), requestBody: readTextValue(value.requestBody),
          responseHeaders: readJsonRecord(value.responseHeaders), responseBody: readTextValue(value.responseBody) };
      });
  }

  async close(): Promise<void> {
    if (!this.#database) return;
    const pending = this.#database;
    this.#database = undefined;
    try { (await pending).close(); } catch { /* failed lazy initialization owns no open database */ }
  }
}

function storedText(value: string | null, limit = FAILURE_BODY_LIMIT): Uint8Array | null {
  if (value === null) return null;
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= limit) return encoded;
  let end = limit;
  while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;
  return encoded.subarray(0, end);
}
function readTextValue(value: unknown): string | null {
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return typeof value === "string" ? value : null;
}
function storedJson(value: Record<string, string> | null): Uint8Array | null {
  return value === null ? null : storedText(JSON.stringify(value), 32 * 1024);
}
function readJsonRecord(value: unknown): Record<string, string> | null {
  const text = readTextValue(value);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}
