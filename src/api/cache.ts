/**
 * Tiny in-memory TTL cache and a UTC-day counter. No I/O, no secrets.
 * Used for crawler-hot discovery documents, short-lived ticker payloads, and the MCP free-tier quota.
 */
export class TtlCache<V> {
  private readonly m = new Map<string, { t: number; v: V }>();
  constructor(readonly ttlMs: number, readonly max = 400) {}
  get(key: string): V | undefined {
    const e = this.m.get(key);
    if (!e) return undefined;
    if (Date.now() - e.t >= this.ttlMs) { this.m.delete(key); return undefined; }
    return e.v;
  }
  set(key: string, v: V): V {
    if (this.m.size >= this.max) this.m.clear();
    this.m.set(key, { t: Date.now(), v });
    return v;
  }
  getOrSet(key: string, fn: () => V): V {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    return this.set(key, fn());
  }
  size(): number { return this.m.size; }
  clear(): void { this.m.clear(); }
}

/** Per-key counter that resets at UTC midnight. `peek` does not increment. */
export class DailyCounter {
  private readonly m = new Map<string, { day: string; n: number }>();
  constructor(readonly max = 20_000, private readonly now: () => Date = () => new Date()) {}
  private today(): string { return this.now().toISOString().slice(0, 10); }
  peek(key: string): number {
    const e = this.m.get(key);
    const day = this.today();
    return e && e.day === day ? e.n : 0;
  }
  take(key: string): number {
    const day = this.today();
    let e = this.m.get(key);
    if (!e || e.day !== day) e = { day, n: 0 };
    e.n++;
    this.m.set(key, e);
    if (this.m.size > this.max) this.m.clear();
    return e.n;
  }
  clear(): void { this.m.clear(); }
}
