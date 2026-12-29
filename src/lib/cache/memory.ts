import type { CacheDriver } from './types';

interface Entry {
  value: unknown;
  /** 过期时间戳（毫秒），0 表示永不过期 */
  expiresAt: number;
}

/**
 * 进程内缓存（无 Redis 时的回退实现）。
 * - TTL 惰性过期
 * - 容量上限 + LRU 淘汰，避免内存无限增长
 * - 主动清理定时器（unref，不阻塞进程退出）
 */
export class MemoryCache implements CacheDriver {
  readonly name = 'memory' as const;

  #store = new Map<string, Entry>();
  #maxEntries: number;
  #timer: NodeJS.Timeout | null = null;

  constructor(maxEntries = 5000, sweepIntervalMs = 60_000) {
    this.#maxEntries = maxEntries;
    this.#timer = setInterval(() => this.#sweep(), sweepIntervalMs);
    // 不阻止 Node 进程退出
    this.#timer.unref?.();
  }

  #sweep() {
    const now = Date.now();
    for (const [key, entry] of this.#store) {
      if (entry.expiresAt !== 0 && entry.expiresAt <= now) {
        this.#store.delete(key);
      }
    }
  }

  #evictIfNeeded() {
    if (this.#store.size <= this.#maxEntries) return;
    // Map 迭代顺序即插入顺序，删除最旧的一批（近似 LRU）
    const overflow = this.#store.size - this.#maxEntries;
    let removed = 0;
    for (const key of this.#store.keys()) {
      this.#store.delete(key);
      if (++removed >= overflow) break;
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.#store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== 0 && entry.expiresAt <= Date.now()) {
      this.#store.delete(key);
      return null;
    }
    // 命中后重新插入，维持 LRU 顺序
    this.#store.delete(key);
    this.#store.set(key, entry);
    return entry.value as T;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const ttl = ttlSeconds ?? 0;
    this.#store.set(key, {
      value,
      expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : 0,
    });
    this.#evictIfNeeded();
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) this.#store.delete(key);
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const entry = this.#store.get(key);
    if (entry?.expiresAt && entry.expiresAt <= Date.now()) this.#store.delete(key);
    const current = Number(this.#store.get(key)?.value ?? 0);
    const next = current + 1;
    const existing = this.#store.get(key);
    const expiresAt =
      existing && existing.expiresAt !== 0
        ? existing.expiresAt
        : ttlSeconds
          ? Date.now() + ttlSeconds * 1000
          : 0;
    this.#store.set(key, { value: next, expiresAt });
    this.#evictIfNeeded();
    return next;
  }

  async flushPrefix(prefix: string): Promise<void> {
    for (const key of this.#store.keys()) {
      if (key.startsWith(prefix)) this.#store.delete(key);
    }
  }

  async ping(): Promise<boolean> {
    return true;
  }

  dispose() {
    if (this.#timer) clearInterval(this.#timer);
    this.#store.clear();
  }
}
