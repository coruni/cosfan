import { Redis } from 'ioredis';
import type { CacheDriver } from './types';

export interface RedisCacheOptions {
  url: string;
  prefix?: string;
}

/**
 * Redis 缓存驱动。
 * 连接采用 lazyConnect，首次使用时才建立连接；
 * 任何连接/命令异常都会向上抛出，由调用方按业务处理故障。
 */
export class RedisCache implements CacheDriver {
  readonly name = 'redis' as const;

  #client: Redis;
  #prefix: string;

  constructor({ url, prefix = '' }: RedisCacheOptions) {
    this.#prefix = prefix;
    this.#client = new Redis(url, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      commandTimeout: 2500,
      enableOfflineQueue: false,
      connectTimeout: 1500,
      retryStrategy: () => null,
    });
    // 阻止未捕获的 error 事件导致进程崩溃
    this.#client.on('error', () => {});
  }

  #key(key: string) {
    return `${this.#prefix}${key}`;
  }

  async ready(): Promise<void> {
    if (this.#client.status === 'wait' || this.#client.status === 'end') {
      await this.#client.connect();
    }
    await this.#client.ping();
  }

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.#client.get(this.#key(key));
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const payload = JSON.stringify(value);
    if (ttlSeconds && ttlSeconds > 0) {
      await this.#client.set(this.#key(key), payload, 'EX', ttlSeconds);
    } else {
      await this.#client.set(this.#key(key), payload);
    }
  }

  async del(...keys: string[]): Promise<void> {
    if (!keys.length) return;
    await this.#client.del(...keys.map((k) => this.#key(k)));
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const full = this.#key(key);
    if (!ttlSeconds) return this.#client.incr(full);
    return Number(await this.#client.eval(
      "local n = redis.call('INCR', KEYS[1]); if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end; return n",
      1, full, ttlSeconds,
    ));
  }

  async flushPrefix(prefix: string): Promise<void> {
    const pattern = `${this.#prefix}${prefix}*`;
    let cursor = '0';
    do {
      const [next, keys] = await this.#client.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        200,
      );
      cursor = next;
      if (keys.length) await this.#client.del(...keys);
    } while (cursor !== '0');
  }

  async ping(): Promise<boolean> {
    const result = await this.#client.ping();
    return result === 'PONG';
  }

  async quit(): Promise<void> {
    if (this.#client.status === 'end' || this.#client.status === 'wait') return;
    // Some servers acknowledge QUIT before closing the socket. Do not let
    // sharedRedis() reuse the connection while ioredis still reports ready.
    const ended = new Promise<void>(resolve => this.#client.once('end', resolve));
    try {
      await this.#client.quit();
    } finally {
      this.#client.disconnect();
      await ended;
    }
  }

  get client(): Redis {
    return this.#client;
  }
}
