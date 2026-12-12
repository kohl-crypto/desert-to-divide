// In-memory sliding-window counters (spec 5: kept in memory for at most 1 hour; here pruned per use).
export const MIN = 60000, HOUR = 3600000, DAY = 86400000;
export class Limiter {
  constructor(clock) { this.clock = clock; this.b = new Map(); }
  _live(bucket, windowMs) {
    const now = this.clock();
    const arr = (this.b.get(bucket) ?? []).filter((t) => now - t < windowMs);
    this.b.set(bucket, arr);
    return arr;
  }
  /** Seconds to wait if `limit` events already happened inside the window, else 0. Does not record. */
  wait(bucket, limit, windowMs) {
    const arr = this._live(bucket, windowMs);
    if (arr.length < limit) return 0;
    return Math.max(1, Math.ceil((arr[arr.length - limit] + windowMs - this.clock()) / 1000));
  }
  record(bucket, windowMs = HOUR) { this._live(bucket, windowMs).push(this.clock()); }
  /** Check then record; returns 0 when allowed or the Retry-After seconds. */
  hit(bucket, limit, windowMs) {
    const w = this.wait(bucket, limit, windowMs);
    if (w === 0) this.record(bucket, windowMs);
    return w;
  }
  prune() { const now = this.clock(); for (const [k, v] of this.b) { const f = v.filter((t) => now - t < DAY); if (f.length) this.b.set(k, f); else this.b.delete(k); } }
}
