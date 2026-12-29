// Each entry owns one in-flight request. A forced read joins it, while ordinary
// reads can keep using the last successful value during background refresh.
export class RefreshCache<T> {
  private readonly ttl: number;
  private readonly load: (signal?: AbortSignal) => Promise<T>;
  private readonly valid: (value: T) => boolean;
  private readonly fallback?: T;
  private pending?: Promise<T>;
  private value?: T;
  private failed = false;
  private expires = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<() => void>();

  constructor(ttl: number, load: (signal?: AbortSignal) => Promise<T>, valid = (_: T) => true, fallback?: T) {
    this.ttl = ttl;
    this.load = load;
    this.valid = valid;
    this.fallback = fallback;
  }

  peek() { return this.ttl ? this.value : undefined; }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    if (!this.expires) this.expires = Date.now() + this.ttl;
    this.schedule();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) clearTimeout(this.timer);
    };
  }

  private schedule() {
    clearTimeout(this.timer);
    if (!this.listeners.size || !this.ttl || this.pending) return;
    // Node and Bun timers accept at most a signed 32-bit delay.
    this.timer = setTimeout(() => {
      if (Date.now() < this.expires) this.schedule();
      else void this.read(true).catch(() => {});
    }, Math.max(0, Math.min(this.expires - Date.now(), 2_147_483_647)));
    this.timer.unref();
  }

  read(force = false, signal?: AbortSignal): Promise<T> {
    if (!force && this.ttl && this.value !== undefined) {
      if (Date.now() >= this.expires) void this.read(true).catch(() => {});
      return Promise.resolve(this.value);
    }
    if (!force && this.fallback !== undefined && this.failed && Date.now() < this.expires) return Promise.resolve(this.fallback);
    if (!this.pending) {
      clearTimeout(this.timer);
      this.pending = this.load(signal).then(value => {
        this.failed = !this.valid(value);
        if (!this.failed) {
          if (this.ttl) this.value = value;
          this.expires = Date.now() + this.ttl;
          for (const notify of this.listeners) notify();
        } else {
          this.expires = Date.now() + Math.min(this.ttl, 60_000);
        }
        return value;
      }, error => {
        this.expires = Date.now() + Math.min(this.ttl, 60_000);
        this.failed = true;
        if (this.fallback !== undefined) return this.value ?? this.fallback;
        throw error;
      }).finally(() => {
        this.pending = undefined;
        this.schedule();
      });
    }
    return this.pending;
  }
}
