import type { RequestHistoryStore } from "./request-history.ts";

const INITIAL_BACKOFF = 60_000;
const MAX_BACKOFF = 30 * 60_000;

type Failure<T> = { value: T } | { error: unknown };

interface CacheOptions<T> {
  valid?: (value: T) => boolean;
  fallback?: T;
  store?: RequestHistoryStore;
  identity: string;
  decode: (value: unknown) => T;
  stop?: AbortSignal;
}

export class RefreshCache<T> {
  private readonly ttl: number;
  private readonly load: (signal?: AbortSignal) => Promise<T>;
  private readonly options: CacheOptions<T>;
  private restored?: Promise<void>;
  private pending?: Promise<T>;
  private value?: T;
  private failure?: Failure<T>;
  private backoff = 0;
  private expires = 0;
  private readonly listeners = new Set<() => void>();

  constructor(ttl: number, load: (signal?: AbortSignal) => Promise<T>, options: CacheOptions<T>) {
    this.ttl = ttl;
    this.load = load;
    this.options = options;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private async restore(store: RequestHistoryStore) {
    const { identity, decode } = this.options;
    try {
      const row = await store.readCache(identity);
      if (!row) return;
      this.value = decode(row.value);
      this.expires = row.savedAt + this.ttl;
    } catch {
      console.warn("[advanced-provider] 缓存快照读取失败，将按需重新查询");
    }
  }

  async snapshot() {
    if (this.ttl && this.options.store) await (this.restored ??= this.restore(this.options.store));
    return this.value;
  }

  async settle() {
    await this.restored;
    await this.pending?.catch(() => {});
  }

  private fail(failure: Failure<T>) {
    this.failure = failure;
    this.backoff = this.backoff ? Math.min(this.backoff * 2, MAX_BACKOFF) : INITIAL_BACKOFF;
    this.expires = Date.now() + this.backoff;
  }

  private async refresh(signal?: AbortSignal): Promise<T> {
    const { valid, fallback, store, identity, stop } = this.options;
    let value: T;
    try {
      stop?.throwIfAborted();
      value = await this.load(signal);
      stop?.throwIfAborted();
    } catch (error) {
      if (!signal?.aborted && !stop?.aborted) this.fail({ error });
      if (fallback !== undefined) return this.value ?? fallback;
      throw error;
    }
    if (valid && !valid(value)) {
      this.fail({ value });
      return value;
    }
    const savedAt = Date.now();
    if (this.ttl && store) {
      try { await store.writeCache(identity, savedAt, value); }
      catch { console.warn("[advanced-provider] 缓存快照保存失败，仅使用内存缓存"); }
    }
    this.failure = undefined;
    this.backoff = 0;
    if (this.ttl) this.value = value;
    this.expires = savedAt + this.ttl;
    for (const notify of this.listeners) notify();
    return value;
  }

  async read(force = false, signal?: AbortSignal): Promise<T> {
    if (this.options.store) await this.snapshot();
    if (!force && Date.now() < this.expires) {
      if (this.value !== undefined) return this.value;
      if (this.failure) {
        if (this.options.fallback !== undefined) return this.options.fallback;
        if ("value" in this.failure) return this.failure.value;
        throw this.failure.error;
      }
    }
    // A stale hit outlives the caller. Only runtime retirement cancels its refresh.
    const stale = !force && this.value !== undefined;
    if (!this.pending) {
      this.pending = this.refresh(stale ? undefined : signal).finally(() => { this.pending = undefined; });
      if (stale) void this.pending.catch(() => {});
    }
    return stale ? this.value! : this.pending;
  }
}
