import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { findTitleMatches } from '@/lib/db/article-title';
import { normalizeNewArticleTitle } from '@/lib/article-title';

export const prerender = false;

export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const db = getDb();
  if (!db) return json({ ok: false }, 503);
  const title = normalizeNewArticleTitle(context.url.searchParams.get('title') ?? '');
  const workId = context.url.searchParams.get('workId') ?? '';
  if (!title || title.length > 200 || (workId && !/^[1-9]\d{0,17}$/.test(workId))) {
    return json({ ok: false }, 400);
  }

  const data = await findTitleMatches(db, title, workId);
  return json({ ok: true, data });
}
