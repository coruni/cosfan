import type { APIContext } from 'astro';
import { json, readBody } from '@/lib/api/handler';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { getDb } from '@/lib/db/client';
import { cacheInvalidate } from '@/lib/cache';
import { parseReviewIds, workMatches } from '@/lib/article-review';

export const prerender = false;

export async function POST(context: APIContext) {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) return json({ ok: false }, 403);
  const db = getDb();
  if (!db) return json({ ok: false }, 503);
  const body = await readBody(context);
  const data = parseReviewIds(body);
  if (!data?.coserId || typeof body.id !== 'string' || !/^[1-9]\d{0,17}$/.test(body.id)
    || typeof body.version !== 'string' || !Number.isFinite(Date.parse(body.version))) {
    return json({ ok: false }, 400);
  }
  const id = BigInt(body.id);
  const updatedAt = new Date(body.version);
  const select = { id: true, name: true } as const;
  try {
    const result = await db.$transaction(async tx => {
      if (data.characterId) {
        const character = await tx.character.findUnique({
          where: { id: data.characterId }, select: { workId: true },
        });
        if (!workMatches(data.workId, character)) return 'mismatch';
      }
      const saved = await tx.article.updateMany({ where: { id, updatedAt }, data });
      if (!saved.count) return 'stale';
      return tx.article.findUniqueOrThrow({ where: { id }, select: {
        updatedAt: true, coser: { select }, work: { select }, character: { select },
      } });
    });
    if (result === 'mismatch') return json({ ok: false }, 422);
    if (result === 'stale') return json({ ok: false }, 409);
    await cacheInvalidate('article:');
    const ref = (item: { id: bigint; name: string } | null) =>
      item && { id: String(item.id), name: item.name };
    return json({ ok: true, version: result.updatedAt.toISOString(),
      coser: ref(result.coser), work: ref(result.work), character: ref(result.character) });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2003') return json({ ok: false }, 400);
    throw error;
  }
}
