import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';

export const prerender = false;

export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const db = getDb();
  if (!db) return json({ ok: false }, 503);
  const q = (context.url.searchParams.get('q') ?? '').trim();
  const workId = context.url.searchParams.get('workId');
  if (workId && !/^[1-9]\d{0,17}$/.test(workId)) return json({ ok: false }, 400);
  const rows = await db.character.findMany({
    where: {
      OR: q ? [{ name: { contains: q, mode: 'insensitive' } }, { aliases: { contains: q, mode: 'insensitive' } }] : undefined,
      workId: workId ? BigInt(workId) : undefined,
    },
    select: { id: true, name: true, workId: true, work: { select: { name: true } } },
    orderBy: [{ sort: 'asc' }, { id: 'desc' }],
    take: 200,
  });

  return json({
    ok: true,
    data: rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      workId: row.workId === null ? null : Number(row.workId),
      workName: row.work?.name ?? null,
    })),
  });
}
