import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../env';
import { cacheGet, cacheSet } from './index';

const secret = /^[a-f0-9]{64}$/i.test(env.redisEncryptionKey ?? '')
  ? Buffer.from(env.redisEncryptionKey!, 'hex') : null;

export async function privateGet<T>(key: string): Promise<T | null> {
  if (!secret) return null;
  const encoded = await cacheGet<string>(key);
  if (!encoded) return null;
  try {
    const data = Buffer.from(encoded, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', secret, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(env.redisPrefix + key));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString());
  } catch {
    return null;
  }
}

export async function privateSet(key: string, value: unknown, ttl = 30) {
  if (!secret) return;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, iv);
  cipher.setAAD(Buffer.from(env.redisPrefix + key));
  const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  await cacheSet(key, Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64'), ttl);
}
