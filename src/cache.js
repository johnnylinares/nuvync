/**
 * Lightweight memory-bounded LRU + TTL cache.
 */
export class LruCache {
  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(20, Number(maxEntries) || 500);
    this.map = new Map();
    this._sweepTimer = setInterval(() => this.sweepExpired(), 5 * 60_000);
    if (this._sweepTimer.unref) this._sweepTimer.unref();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlSeconds = 3600) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, {
      value,
      expiresAt: Date.now() + Math.max(5, Number(ttlSeconds) || 3600) * 1000,
    });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  sweepExpired() {
    const now = Date.now();
    for (const [key, entry] of this.map) {
      if (now > entry.expiresAt) this.map.delete(key);
    }
  }

  clear() {
    this.map.clear();
  }

  destroy() {
    clearInterval(this._sweepTimer);
    this.clear();
  }
}
