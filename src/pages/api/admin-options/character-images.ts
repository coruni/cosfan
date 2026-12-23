import type { APIContext } from 'astro';
import { json, readBody } from '@/lib/api/handler';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { cacheInvalidate } from '@/lib/cache';
import { getDb } from '@/lib/db/client';
import { enrichCharacter } from '@/lib/enrich';
import { matchCast, workCast } from '@/lib/enrich/work-cast';
import { localizeProfileImages } from '@/lib/storage/remote';

export const prerender = false;

export async function POST(context: APIContext) {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) return json({ ok: false }, 403);
  const db = getDb();
  if (!db) return json({ ok: false }, 503);
  const { after } = await readBody(context);
  if (!/^\d{1,19}$/.test(String(after)) || BigInt(String(after)) > 9223372036854775807n) {
    return json({ ok: false }, 422);
  }
  const row = await db.character.findFirst({
    where: {
      id: { gt: BigInt(String(after)) },
      OR: [{ avatar: null }, { avatar: '' }, { background: null }, { background: '' }],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true, name: true, aliases: true, workId: true, avatar: true, background: true,
      work: { select: { name: true } },
    },
  });
  if (!row) return json({ ok: true, done: true });
  const next = String(row.id);
  try {
    const { work, ...original } = row;
    const match = work && matchCast(await workCast(work.name), row.name, row.aliases.split('\n'));
    const source = match?.avatar ? match : work && await enrichCharacter(work.name, row.name).catch(() => null);
    const avatar = row.avatar || source?.avatar || row.background;
    const background = row.background || source?.background || avatar;
    if (!avatar || !background) return json({ ok: true, next, updated: false });
    const data = await localizeProfileImages({
      ...(!row.avatar ? { avatar } : {}),
      ...(!row.background ? { background } : {}),
    });
    // A manual edit made during the remote lookup takes precedence.
    const result = await db.character.updateMany({ where: original, data });
    if (result.count) await Promise.all([cacheInvalidate('work'), cacheInvalidate('character')]);
    return json({ ok: true, next, updated: result.count > 0 });
  } catch (error) {
    console.warn('[character-images]', next, error);
    return json({ ok: true, next, failed: true });
  }
}
