import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { env } from '../env';
import { sharedRedis } from './index';

export function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

const OWNED = "if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end ";

/** Cross-process coordination. The task must recheck the durable result after acquiring. */
export async function withLease<T>(name: string, task: () => Promise<T>, strict = false): Promise<T> {
  if (!env.redisUrl) return task();
  const key = env.redisPrefix + 'lease:' + fingerprint(name);
  const owner = randomUUID();
  const deadline = Date.now() + 30000;
  let client;
  try {
    client = (await sharedRedis()).client;
    while (!await client.set(key, owner, 'EX', 45, 'NX')) {
      if (Date.now() >= deadline) throw new Error('Redis lease timeout');
      await wait(80 + Math.random() * 120);
    }
  } catch (error) {
    if (strict) throw error;
    return task();
  }

  const redis = client;
  const timer = setInterval(() => {
    void redis.eval(OWNED + "return redis.call('EXPIRE', KEYS[1], 45)", 1, key, owner)
      .catch(() => clearInterval(timer));
  }, 15000);
  timer.unref();
  try {
    return await task();
  } finally {
    clearInterval(timer);
    await redis.eval(OWNED + "return redis.call('DEL', KEYS[1])", 1, key, owner).catch(() => {});
  }
}
