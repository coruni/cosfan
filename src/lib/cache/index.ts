import { env } from '../env';
import { MemoryCache } from './memory';
import { RedisCache } from './redis';
import type { CacheDriver } from './types';

export type { CacheDriver } from './types';
export type CacheMode = 'redis' | 'memory';

interface CacheState {
  driver: CacheDriver;
  mode: CacheMode;
  /** 降级原因，便于日志与 /api/health 输出 */
  reason?: string;
}

let state: CacheState | null = null;
const memory = new MemoryCache();
let redis: RedisCache | undefined;
let connecting: Promise<void> | undefined;
let retryAfter = 0;

/** Security checks and leases must never silently switch to a private Map. */
export async function sharedRedis() {
  if (!env.redisUrl) throw new Error('REDIS_URL required');
  if (Date.now() < retryAfter) throw new Error('Redis temporarily unavailable');
  const driver = redis ??= new RedisCache({ url: env.redisUrl, prefix: env.redisPrefix });
  if (!connecting && driver.client.status !== 'ready') {
    connecting = driver.ready().catch(error => {
      retryAfter = Date.now() + 2000;
      throw error;
    }).finally(() => { connecting = undefined; });
  }
  await connecting;
  return driver;
}

export async function initCache(): Promise<CacheState> {
  if (!env.redisUrl) return state = { driver: memory, mode: 'memory', reason: 'REDIS_URL 未配置' };
  try {
    return state = { driver: await sharedRedis(), mode: 'redis' };
  } catch {
    return state = { driver: memory, mode: 'memory', reason: 'Redis 暂时不可用' };
  }
}

export async function getCache(): Promise<CacheDriver> {
  // On outage, skip caching so stale local entries cannot survive a remote invalidation.
  return env.redisUrl ? sharedRedis() : memory;
}

export async function getCacheState(): Promise<CacheState> {
  return initCache();
}

export function peekCacheState(): CacheState | null {
  return state;
}

/** 读取（失败时按未命中处理，绝不阻断请求） */
export async function cacheGet<T>(key: string): Promise<T | null> {
  try {
    const driver = await getCache();
    return await driver.get<T>(key);
  } catch {
    return null;
  }
}

/** 写入（失败静默，业务不受影响） */
export async function cacheSet<T>(
  key: string,
  value: T,
  ttlSeconds = env.cacheTtl,
): Promise<void> {
  try {
    const driver = await getCache();
    await driver.set(key, value, ttlSeconds);
  } catch {
    // Cache fills are optional.
  }
}

/** 失效一组 key */
export async function cacheDel(...keys: string[]): Promise<void> {
  try {
    const driver = await getCache();
    await driver.del(...keys);
  } catch (error) {
    console.warn('[cache] del 失败:', keys, error);
  }
}

/** 按前缀批量失效（写操作后清理列表缓存） */
export async function cacheInvalidate(prefix: string): Promise<void> {
  try {
    const driver = await getCache();
    await driver.flushPrefix(prefix);
  } catch (error) {
    console.warn('[cache] flushPrefix 失败:', prefix, error);
  }
}

/**
 * 读缓存 → 未命中则执行 loader 并回填。
 * loader 抛错时不写缓存，异常继续上抛由调用方处理。
 */
export async function cached<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  const hit = await cacheGet<T>(key);
  if (hit !== null && hit !== undefined) return hit;

  const value = await loader();
  if (value !== null && value !== undefined) {
    await cacheSet(key, value, ttlSeconds);
  }
  return value;
}

/** 计数限流：返回当前计数 */
export async function cacheHit(key: string, ttlSeconds = 60): Promise<number> {
  try {
    const driver = await getCache();
    return await driver.incr(key, ttlSeconds);
  } catch {
    return Infinity;
  }
}

/** 缓存键统一构造，避免散落的字符串拼接 */
export const cacheKey = {
  siteConfig: () => 'config:public',
  articleList: (params: string) => `article:list:${params}`,
  article: (id: string | number) => `article:detail:v2:${id}`,
  articleRelated: (id: string | number) => `article:related:${id}`,
  coser: (id: string | number) => `coser:${id}`,
  cosers: (params: string) => `cosers:${params}`,
  work: (id: string | number) => `work:${id}`,
  search: (params: string) => `search:${params}`,
  user: (id: string | number) => `user:${id}`,
  dashboard: (name: string) => `dashboard:${name}`,
} as const;
