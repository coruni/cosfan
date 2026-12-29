import { cacheGet, cacheSet } from '../cache';
import { fingerprint } from '../cache/lease';
import { randomBytes } from 'node:crypto';
import { getDb } from '../db/client';

/**
 * 本地会话存储：cookie 里只放 session id，服务端可撤销。
 * access_token / refresh_token 使用同一个 sid（本地无独立签发流程）。
 */
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export interface SessionMeta {
  deviceId?: string;
  userAgent?: string;
  ip?: string;
}

export async function createSession(userId: bigint | number, meta: SessionMeta = {}) {
  const db = getDb();
  if (!db) return null;

  const sid = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000);

  await db.session.create({
    data: {
      id: sid,
      userId: BigInt(userId),
      deviceId: meta.deviceId ?? null,
      userAgent: meta.userAgent ?? null,
      ip: meta.ip ?? null,
      expiresAt,
    },
  });

  return { sid, expiresAt };
}

/** 校验 sid 是否有效，并顺延过期时间（相当于续期） */
export async function resolveSession(sid: string) {
  const db = getDb();
  if (!db || !sid) return null;

  const denied = 'session:denied:' + fingerprint(sid);
  if (await cacheGet(denied)) return null;
  const session = await db.session.findUnique({ where: { id: sid } });
  if (!session) {
    if (/^[a-f0-9]{64}$/.test(sid)) await cacheSet(denied, true, 60);
    return null;
  }

  if (session.expiresAt.getTime() < Date.now()) {
    await db.session.delete({ where: { id: sid } }).catch(() => {});
    return null;
  }

  // 剩余不足 7 天时续期，避免活跃用户中途掉线
  if (session.expiresAt.getTime() - Date.now() < 7 * 24 * 3600 * 1000) {
    await db.session
      .update({
        where: { id: sid },
        data: { expiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000) },
      })
      .catch(() => {});
  }

  return session;
}

export async function deleteSession(sid: string): Promise<void> {
  const db = getDb();
  if (!db || !sid) return;
  await cacheSet('session:denied:' + fingerprint(sid), true, SESSION_TTL_SECONDS);
  await db.session.delete({ where: { id: sid } }).catch(() => {});
}

/** sid → userId（供点赞/收藏等个性化查询使用） */
export async function userIdOfSession(sid?: string): Promise<number | null> {
  if (!sid) return null;
  const session = await resolveSession(sid);
  return session ? Number(session.userId) : null;
}
