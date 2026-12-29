import { privateGet, privateSet } from '../cache/private';
import { cacheDel } from '../cache';
import { timingSafeEqual } from 'node:crypto';
import { getDb } from '../db/client';

/** 配置表里存放采集工具密钥的键名 */
export const INGEST_TOKEN_KEY = 'ingest_token';

/**
 * 读取采集工具密钥。
 *
 * 不走 publicConfig（那份配置是白名单，会漏字段），
 * 直接查 configs 表。30 秒加密共享缓存，避免每张图都打一次库。
 */

export async function readIngestToken(force = false): Promise<string> {
  const hit = force ? null : await privateGet<string>('config:private:ingest');
  if (hit !== null) return hit;

  const db = getDb();
  if (!db) return '';

  try {
    const row = await db.config.findUnique({ where: { key: INGEST_TOKEN_KEY } });
    const value = (row?.value ?? '').trim();
    await privateSet('config:private:ingest', value);
    return value;
  } catch {
    return '';
  }
}

export function invalidateIngestToken() {
  return cacheDel('config:private:ingest', 'config:private:open-api');
}

/**
 * 校验请求是否来自采集工具。
 *
 * 故意 fail-closed：站点没配置密钥时一律拒绝，
 * 否则任何知道路径的人都能往站里灌文章。
 */
/** 支持三种常见的 key 携带方式，任选其一即可。 */
function requestToken(request: Request, body?: Record<string, unknown>): string {
  const authorization = (request.headers.get('authorization') ?? '').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization);
  if (bearer) return bearer[1].trim();
  const fromHeader = request.headers.get('x-api-key') ?? request.headers.get('x-ingest-token') ?? '';
  if (fromHeader.trim()) return fromHeader.trim();
  return typeof body?.token === 'string' ? body.token.trim() : '';
}

export async function isIngestAuthorized(
  request: Request,
  body?: Record<string, unknown>,
): Promise<boolean> {
  const configured = await readIngestToken();
  if (!configured) return false;

  // 依次接受 Authorization: Bearer <key>、X-API-Key: <key>、
  // X-Ingest-Token: <key>（文章接口兼容 body.token），任选其一。
  const provided = requestToken(request, body);
  if (!provided) return false;

  const a = Buffer.from(provided);
  const b = Buffer.from(configured);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
