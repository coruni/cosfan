import type { Db } from './entities';
import { matchTitleName, matchTitleRelations, type TitleOption } from '../article-title';

/** 后台表单和工具投稿共用候选查询与重名判定。 */
export async function findTitleMatches(db: Db, title: string, workId = '', enabledOnly = false) {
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
      SELECT 'work', id::text, name, NULL FROM works WHERE (NOT ${enabledOnly} OR status = 'ENABLED')
      UNION ALL
      SELECT 'character', id::text, name, work_id::text FROM characters
    ) candidates
    LEFT JOIN works w ON w.id = candidates."workId"::bigint
    WHERE (NOT ${enabledOnly} OR w.id IS NULL OR w.status = 'ENABLED')
      AND strpos(lower(${title}::text), lower(trim(regexp_replace(candidates.name, '[[:space:]_＿]+', ' ', 'g')))) > 0
  `;
  const coser = matchTitleName(title, rows.filter(row => row.kind === 'coser'));
  const relations = matchTitleRelations(title, rows.filter(row => row.kind === 'work'),
    rows.filter(row => row.kind === 'character'), workId);
  return { coser, ...relations };
}
