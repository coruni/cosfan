import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { matchTitleName, matchTitleRelations, type TitleOption, normalizeNewArticleTitle } from '@/lib/article-title';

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

  type Candidate = TitleOption & {
    kind: 'coser' | 'work' | 'character';
    workId: string | null;
    workName: string | null;
  };
  const rows = await db.$queryRaw<Candidate[]>`
    SELECT candidates.*, w.name AS "workName"
    FROM (
      SELECT 'coser' AS kind, id::text, name, NULL::text AS "workId" FROM categories
      UNION ALL
      SELECT 'work', id::text, name, NULL FROM works
      UNION ALL
      SELECT 'character', id::text, name, work_id::text FROM characters
    ) candidates
    LEFT JOIN works w ON w.id = candidates."workId"::bigint
    WHERE strpos(lower(${title}::text), lower(trim(regexp_replace(candidates.name, '_+', ' ', 'g')))) > 0
  `;
  const coser = matchTitleName(title, rows.filter(row => row.kind === 'coser'));
  const relations = matchTitleRelations(title, rows.filter(row => row.kind === 'work'),
    rows.filter(row => row.kind === 'character'), workId);
  return json({ ok: true, data: { coser, ...relations } });
}
