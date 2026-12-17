export interface BoundedTtlCacheOptions {
  maxEntries: number;
  defaultTtlMs?: number;
  now?: () => number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt?: number;
}

/**
 * Bounded LRU cache with optional lazy TTL expiration.
 * Prevents unbounded module-level Map growth in long-lived controller processes
 * while preserving the core Map API (get, set, has, delete, clear, size).
 */
export class BoundedTtlCache<K, V> {
  private readonly entries = new Map<K, CacheEntry<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs?: number;
  private readonly now: () => number;

  constructor(options: BoundedTtlCacheOptions) {
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries));
    this.defaultTtlMs =
      options.defaultTtlMs !== undefined && options.defaultTtlMs >= 0 ? options.defaultTtlMs : undefined;
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.isExpired(entry)) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  has(key: K): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (this.isExpired(entry)) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  set(key: K, value: V, ttlMs?: number): this {
    const effectiveTtl = ttlMs ?? this.defaultTtlMs;
    const expiresAt = effectiveTtl !== undefined ? this.now() + effectiveTtl : undefined;
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired();
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(key, { value, expiresAt });
    return this;
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  keys(): IterableIterator<K> {
    this.pruneExpired();
    return this.entries.keys();
  }

  private isExpired(entry: CacheEntry<V>): boolean {
    return entry.expiresAt !== undefined && this.now() > entry.expiresAt;
  }

  private pruneExpired(): void {
    for (const [key, entry] of this.entries) {
      if (this.isExpired(entry)) {
        this.entries.delete(key);
      }
    }
  }
}
