import type { APIContext } from 'astro';
import { json, readBody } from '@/lib/api/handler';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { getDb } from '@/lib/db/client';
import { lookupAliases } from '@/lib/enrich/aliases';
import { mergeAliases } from '@/lib/aliases';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

/** 每次处理一条，关闭页面或点击停止后不再请求下一条。 */
export async function POST(context: APIContext) {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) return json({ ok: false }, 403);
  const db = getDb();
  if (!db) return json({ ok: false }, 503);
  const { target, after } = await readBody(context);
  if ((target !== 'characters' && target !== 'parodies') || !/^\d{1,19}$/.test(String(after))) {
    return json({ ok: false }, 422);
  }
  const query = { where: { id: { gt: BigInt(String(after)) } }, orderBy: { id: 'asc' as const } };
  const select = { id: true, name: true, aliases: true };
  const row = target === 'characters'
    ? await db.character.findFirst({ ...query, select: { ...select, work: { select: { name: true } } } })
    : await db.work.findFirst({ ...query, select });
  if (!row) return json({ ok: true, done: true });
  const next = String(row.id);
  const work = (row as { work?: { name: string } | null }).work?.name;
  if (target === 'characters' && !work) return json({ ok: true, next, updated: false });
  try {
    const names = await lookupAliases(row.name, work);
    const aliases = mergeAliases(row.name, row.aliases, names);
    if (!names || aliases === row.aliases) return json({ ok: true, next, updated: false });
    const change = { where: { id: row.id, name: row.name, aliases: row.aliases }, data: { aliases } };
    const result = target === 'characters'
      ? await db.character.updateMany(change)
      : await db.work.updateMany(change);
    if (result.count) await Promise.all([cacheInvalidate('work'), cacheInvalidate('character:list')]);
    return json({ ok: true, next, updated: result.count > 0 });
  } catch (error) {
    console.warn('[aliases]', target, next, error);
    return json({ ok: true, next, failed: true });
  }
}
