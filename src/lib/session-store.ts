import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink, utimes } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { JsonObject } from "./types.ts";
import { initializePrivateFile } from "./private-files.ts";

export const PREFIX_TTL_MS = 24 * 60 * 60 * 1000;
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export class PrivateWriteError extends Error {
  readonly committed: boolean = true;
  constructor(cause: unknown) {
    super("private file committed but directory synchronization failed", { cause });
    this.name = "PrivateWriteError";
  }
}

export async function writePrivateFile(path: string, text: string): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  const file = await open(temp, "wx", 0o600);
  let closed = false;
  try {
    if (process.platform === "win32") await initializePrivateFile(temp);
    await file.writeFile(text);
    await file.sync();
    await file.close();
    closed = true;
    await rename(temp, path);
  } catch (error) {
    if (!closed) await file.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
  // Rename is the commit point. A directory fsync failure must still surface,
  // but configuration callers need to know the new file is already visible.
  // Windows does not support directory fsync (EPERM in Node and Bun).
  if (process.platform !== "win32") {
    try {
      const directory = await open(dirname(path), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) { throw new PrivateWriteError(error); }
  }
}

// Records are atomic and fsynced before the client sees completion. Session
// transactions use OS-owned SQLite locks, shared across overlapping Bun hosts.
// A crash releases the lock automatically; the pending journal stays on disk.
export class SessionStore {
  readonly directory: string;
  private nextPrefixCleanup = 0;
  private readonly prefixLocks: SessionLocks;
  constructor(directory: string) {
    this.directory = resolve(directory);
    this.prefixLocks = new SessionLocks(directory);
  }
  async start() { await mkdir(this.directory, { recursive: true, mode: 0o700 }); }

  path(namespace: string, kind: string, id: string) {
    const suffix = kind === "prefix" ? ".prefix.json" : ".json";
    return join(this.directory, hash(JSON.stringify([namespace, kind, id])) + suffix);
  }

  async cleanupPrefixes() {
    const now = Date.now();
    if (now < this.nextPrefixCleanup) return;
    this.nextPrefixCleanup = now + 10 * 60 * 1000;
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith(".prefix.json")) continue;
      const file = join(this.directory, name);
      try {
        if (now - (await stat(file)).mtimeMs < PREFIX_TTL_MS) continue;
        // A different host may replace the expired record while we wait.
        await this.prefixLocks.run(file, null, async () => {
          if (now - (await stat(file)).mtimeMs >= PREFIX_TTL_MS) await unlink(file);
        });
      } catch { /* Best-effort reclamation. Readers enforce the exact deadline. */ }
    }
  }

  async get<T = JsonObject>(namespace: string, kind: string, id: string): Promise<T | null> {
    let record: { version: number; namespace: string; kind: string; id: string; value: T };
    try { record = JSON.parse(await readFile(this.path(namespace, kind, id), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    // Only a missing file can signal absence to callers reserving an attempt.
    if (record.version !== 1 || record.namespace !== namespace || record.kind !== kind || record.id !== id || record.value == null) throw new Error("invalid session record");
    return record.value;
  }

  async put(namespace: string, kind: string, id: string, value: JsonObject) {
    const file = this.path(namespace, kind, id);
    const write = () => writePrivateFile(file, JSON.stringify({ version: 1, namespace, kind, id, value }));
    if (kind === "prefix") return this.prefixLocks.run(file, null, write);
    await write();
  }

  async close() {}
}

type LockDatabase = Pick<DatabaseSync, "exec" | "close">;
let databaseClass: Promise<new (file: string) => LockDatabase> | undefined;
// Keep native handles strongly reachable while a streaming transaction waits.
const activeDatabases = new Set<LockDatabase>();
const activeLockFiles = new Map<string, number>();
const lockCleanupAt = new Map<string, number>();
const LOCK_FILE_TTL_MS = 24 * 60 * 60 * 1000;
const LOCK_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

async function cleanupLockFiles(directory: string) {
  const now = Date.now(), previous = lockCleanupAt.get(directory) ?? 0;
  if (now - previous < LOCK_CLEANUP_INTERVAL_MS) return;
  if (lockCleanupAt.size >= 256) {
    for (const [key, at] of lockCleanupAt) if (now - at >= LOCK_CLEANUP_INTERVAL_MS) lockCleanupAt.delete(key);
    if (lockCleanupAt.size >= 256) {
      const oldest = lockCleanupAt.keys().next().value;
      if (oldest !== undefined) lockCleanupAt.delete(oldest);
    }
  }
  lockCleanupAt.set(directory, now);
  let names: string[];
  try { names = await readdir(directory); } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".sqlite")) continue;
    const file = join(directory, name);
    if (activeLockFiles.has(file)) continue;
    try {
      if (now - (await stat(file)).mtimeMs > LOCK_FILE_TTL_MS) await unlink(file);
    } catch { /* Concurrent cleanup or an active process owns the file. */ }
  }
}

async function openLockDatabase(file: string) {
  databaseClass ??= (async () => {
    if (globalThis.Bun) return (await import("bun:sqlite")).Database;
    return (await import("node:sqlite")).DatabaseSync;
  })();
  const Database = await databaseClass;
  // Precreate with private permissions; SQLite must not inherit a loose umask.
  try { const handle = await open(file, "wx", 0o600); await handle.close(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  return new Database(file);
}

export class SessionLocks {
  readonly directory: string;
  constructor(directory: string) { this.directory = resolve(directory, ".locks"); }

  async run<T>(key: string, signal: AbortSignal | null | undefined, fn: () => T | Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await cleanupLockFiles(this.directory);
    const file = join(this.directory, hash(key) + ".sqlite");
    activeLockFiles.set(file, (activeLockFiles.get(file) ?? 0) + 1);
    let db: LockDatabase;
    try { db = await openLockDatabase(file); }
    catch (error) {
      const count = (activeLockFiles.get(file) ?? 1) - 1;
      if (count > 0) activeLockFiles.set(file, count); else activeLockFiles.delete(file);
      throw error;
    }
    activeDatabases.add(db);
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA cache_size = -256");
      await utimes(file, new Date(), new Date()).catch(() => {});
      for (;;) {
        signal?.throwIfAborted();
        try {
          // Initialize a stable SQLite file before acquiring the write lock.
          db.exec("CREATE TABLE IF NOT EXISTS session_lock (id INTEGER PRIMARY KEY)");
          db.exec("BEGIN IMMEDIATE"); break;
        }
        catch (error) {
          if (!/busy|locked/i.test((error as Error).message)) throw error;
          await new Promise<void>((r) => setTimeout(r, 20));
        }
      }
      try { signal?.throwIfAborted(); return await fn(); }
      finally { db.exec("ROLLBACK"); }
    } finally {
      activeDatabases.delete(db);
      db.close();
      const count = (activeLockFiles.get(file) ?? 1) - 1;
      if (count > 0) activeLockFiles.set(file, count); else activeLockFiles.delete(file);
    }
  }
}
