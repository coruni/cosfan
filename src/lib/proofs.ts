import { randomBytes, createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { sharedRedis } from './cache';
import { env } from './env';
import { meetsTarget, DIFFICULTY } from './download-proof';

// Keep both keys in one Redis hash slot. The first issuance starts the window.
const ISSUE = `
  if tonumber(redis.call('GET', KEYS[1]) or '0') >= 20 then return 0 end
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('EXPIRE', KEYS[1], 60) end
  redis.call('SET', KEYS[2], '1', 'EX', 120)
  return 1
`;

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function createProofStore(client: Redis, prefix: string, difficulty = DIFFICULTY) {
  function keys(ip: string, article: string, device: string, id: string) {
    const base = prefix + 'pow:v1:{' + hash(ip) + '}:';
    const binding = hash(JSON.stringify([article, device, difficulty]));
    return [base + 'limit', base + binding + ':' + id] as const;
  }

  return {
    async issue(ip: string, article: string, device: string) {
      const id = randomBytes(20).toString('hex');
      const issued = await client.eval(ISSUE, 2, ...keys(ip, article, device, id));
      return issued === 1 ? { id, difficulty } : null;
    },
    async consume(id: string, ip: string, article: string, device: string, nonce: unknown) {
      if (!/^[a-f0-9]{40}$/.test(id)) return false;
      const [, key] = keys(ip, article, device, id);
      // DEL returns 1 only to the first matching submission, even across instances.
      if (await client.del(key) !== 1) return false;
      if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 0) return false;
      const digest = createHash('sha256').update(id + ':' + nonce).digest();
      return meetsTarget(digest, difficulty);
    },
  };
}

export async function getProofStore() {
  return createProofStore((await sharedRedis()).client, env.redisPrefix);
}
