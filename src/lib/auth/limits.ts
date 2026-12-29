import { env } from '../env';
import { getCache } from '../cache';
import { fingerprint } from '../cache/lease';

const limits = { login: 30, register: 10, reset: 10, password: 10 } as const;

export async function authLimit(action: keyof typeof limits, ip: string, locale: string) {
  const en = locale === 'en';
  try {
    const count = await (await getCache()).incr('limit:auth:' + action + ':' + fingerprint(ip), 60);
    if (count <= limits[action]) return null;
    return Response.json({ ok: false, message: en ? 'Too many attempts. Try again later.' : '操作过于频繁，请稍后重试。' },
      { status: 429, headers: { 'Retry-After': '60' } });
  } catch {
    return Response.json({ ok: false, message: en ? 'Try again later.' : '服务暂时不可用，请稍后重试。' }, { status: 503 });
  }
}

/** Broad traffic guard. Keep stricter endpoint checks independent. */
export async function trafficLimit(ip: string, locale: string) {
  if (!(env.requestLimit > 0)) return null;
  try {
    const count = await (await getCache()).incr('limit:traffic:' + fingerprint(ip), 60);
    if (count <= env.requestLimit) return null;
    const message = locale === 'en' ? 'Too many requests. Try again later.' : '请求过于频繁，请稍后重试。';
    return Response.json({ ok: false, message }, { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' } });
  } catch {
    return null;
  }
}
