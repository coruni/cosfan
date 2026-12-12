/** 缓存驱动统一接口：Redis 与内存实现可互换 */
export interface CacheDriver {
  readonly name: 'redis' | 'memory';
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, ttlSeconds?: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  /** 自增计数器，用于限流等场景 */
  incr(key: string, ttlSeconds?: number): Promise<number>;
  /** 删除前缀匹配的所有键（Redis 使用 SCAN 游标，避免阻塞） */
  flushPrefix(prefix: string): Promise<void>;
  /** 健康检查 */
  ping(): Promise<boolean>;
}
