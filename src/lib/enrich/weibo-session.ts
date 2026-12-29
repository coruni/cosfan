import { cacheDel, cacheGet, cacheSet } from '../cache';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { getDb } from '../db/client';
import { env } from '../env';

const cacheKey = 'config:private:weibo';
export const WEIBO_SESSION_CONFIG = 'weibo_private_sessions';
export type WeiboChannel = 'desktop' | 'mobile';
export type WeiboSessions = Partial<Record<WeiboChannel, string>>;

function sessionKey(): Buffer | null {
  const value = env.enrich.weiboSessionKey;
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const key = Buffer.from(value, 'base64url');
  return key.length === 32 ? key : null;
}

export function normalizeWeiboCookie(input: string): string {
  const cookie = input.trim().replace(/^cookie\s*:\s*/i, '');
  if (!cookie.includes('=') || cookie.length > 16000 || /[^\x20-\x7e]/.test(cookie)
      || !cookie.split(';').every(pair => !pair.trim() || /^[\w!#$%&'*+.^`|~-]+=/.test(pair.trim()))) {
    throw new Error('请粘贴单行 Cookie 请求头的值，例如 SUB=…。');
  }
  return cookie;
}

async function storedSessions(fresh = false): Promise<WeiboSessions> {
  const key = sessionKey();
  if (!key) return {};
  const hit = fresh ? null : await cacheGet<{value: string}>(cacheKey);
  const row = hit ?? await getDb()?.config.findUnique({
    where: { key: WEIBO_SESSION_CONFIG }, select: { value: true },
  });
  if (!row?.value) return {};
  if (!fresh && !hit) await cacheSet(cacheKey, row, 30);
  const [iv, tag, ciphertext] = row.value.split('.');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const data = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]);
    return JSON.parse(data.toString('utf8')) as WeiboSessions;
  } catch {
    throw new Error('无法读取已保存的微博凭据，请核对 WEIBO_SESSION_KEY。');
  }
}

export async function getWeiboSessions(): Promise<WeiboSessions> {
  const saved = await storedSessions();
  // 部署沿用的 WEIBO_COOKIE 仍兼容旧的移动端调用，后台新录入的会话按域名隔离。
  return {
    desktop: saved.desktop ?? env.enrich.weiboCookie,
    mobile: saved.mobile ?? (env.enrich.weiboMobileCookie || env.enrich.weiboCookie),
  };
}

export async function getWeiboSessionStatus() {
  const ready = Boolean(sessionKey() && getDb());
  try {
    const sessions = await getWeiboSessions();
    return { ready, desktop: Boolean(sessions.desktop), mobile: Boolean(sessions.mobile), unreadable: false };
  } catch {
    return { ready, desktop: false, mobile: false, unreadable: true };
  }
}

export async function saveWeiboSessions(sessions: WeiboSessions | null): Promise<void> {
  const key = sessionKey();
  const db = getDb();
  if (!key || !db) throw new Error('后台保存微博凭据需要配置 WEIBO_SESSION_KEY 和数据库。');
  if (!sessions) {
    await db.config.deleteMany({ where: { key: WEIBO_SESSION_CONFIG } });
    await cacheDel(cacheKey);
    return;
  }
  const values = { ...await storedSessions(true), ...sessions };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  const value = [iv, cipher.getAuthTag(), ciphertext].map(buffer => buffer.toString('base64url')).join('.');
  await db.config.upsert({
    where: { key: WEIBO_SESSION_CONFIG },
    create: { key: WEIBO_SESSION_CONFIG, value, group: 'private' },
    update: { value },
  });
  await cacheDel(cacheKey);
}
