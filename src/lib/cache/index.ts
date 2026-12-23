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
let initPromise: Promise<CacheState> | null = null;

const memory = new MemoryCache();

/**
 * 获取缓存实例。
 * 策略：配置了 REDIS_URL 且连接成功 → Redis；
 * 未配置 / 连接失败 / 运行期报错 → 自动回退进程内内存缓存（无 Redis 也能跑）。
 */
export async function initCache(): Promise<CacheState> {
  if (state) return state;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    if (!env.redisUrl) {
      state = { driver: memory, mode: 'memory', reason: 'REDIS_URL 未配置' };
      return state;
    }

    const redis = new RedisCache({ url: env.redisUrl, prefix: env.redisPrefix });
    try {
      await redis.ready();
      state = { driver: redis, mode: 'redis' };
      console.info('[cache] 已连接 Redis，启用 Redis 缓存');
      return state;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[cache] Redis 不可用（${reason}），已回退到内存缓存`);
      await redis.quit().catch(() => {});
      state = { driver: memory, mode: 'memory', reason };
      return state;
    }
  })();

  return initPromise;
}

export async function getCache(): Promise<CacheDriver> {
  return (await initCache()).driver;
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
  } catch (error) {
    console.warn('[cache] get 失败:', key, error);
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
  } catch (error) {
    console.warn('[cache] set 失败:', key, error);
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
    return 1;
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
