import { privateGet, privateSet } from '../cache/private';
import { timingSafeEqual } from 'node:crypto';
import { getDb } from '../db/client';
import { INGEST_TOKEN_KEY } from '../ingest/auth';

/**
 * 对外查询接口（Open API）的密钥。
 *
 * 读取顺序：configs.open_api_token → 为空时回退 configs.ingest_token。
 * 后台保存配置时统一清理加密缓存。
 * 两条都未配置时 fail-closed（一律 401），不会把站点数据裸奔暴露出去。
 */
export const OPEN_API_TOKEN_KEY = 'open_api_token';

export async function readOpenApiToken(): Promise<string> {
  const hit = await privateGet<string>('config:private:open-api');
  if (hit !== null) return hit;
  const db = getDb();
  if (!db) return '';
  try {
    const rows = await db.config.findMany({
      where: { key: { in: [OPEN_API_TOKEN_KEY, INGEST_TOKEN_KEY] } },
      select: { key: true, value: true },
    });
    const values = new Map(rows.map((row) => [row.key, (row.value ?? '').trim()]));
    const token = values.get(OPEN_API_TOKEN_KEY) || values.get(INGEST_TOKEN_KEY) || '';
    await privateSet('config:private:open-api', token);
    return token;
  } catch {
    return '';
  }
}

/** 支持三种常见的 key 携带方式，方便外部采集器按自身习惯接入。 */
function requestToken(request: Request): string {
  const authorization = (request.headers.get('authorization') ?? '').trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization);
  if (bearer) return bearer[1].trim();
  return (request.headers.get('x-api-key') ?? request.headers.get('x-ingest-token') ?? '').trim();
}

function tokenEquals(provided: string, configured: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(configured);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function isOpenApiAuthorized(request: Request): Promise<boolean> {
  const configured = await readOpenApiToken();
  if (!configured) return false;
  const provided = requestToken(request);
  if (!provided) return false;
  return tokenEquals(provided, configured);
}
