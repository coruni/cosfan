import { cacheInvalidate } from '../cache';
import type { Db } from './client';

/** null 仅用于管理员全量补图。文章可标 NSFW，头像和封面按单图审核结果筛选。 */
export async function fillCoserImages(db: Db, coserId: bigint | null): Promise<number> {
  const count = await db.$executeRaw`
    WITH sources AS (
      SELECT c.id, source.cover, source.photo
      FROM categories c
      CROSS JOIN LATERAL (
        SELECT images.cover, images.photo
        FROM articles a
        CROSS JOIN LATERAL (
          SELECT max(p.url) FILTER (WHERE p.is_cover) AS cover,
                 (array_agg(p.url ORDER BY p.sort, p.id) FILTER (WHERE NOT p.is_cover))[1] AS photo
          FROM (
            SELECT trim(a.cover) AS url, true AS is_cover, NULL::integer AS sort, NULL::bigint AS id
            UNION ALL
            SELECT trim(i.url), false, i.sort, i.id FROM article_images i WHERE i.article_id = a.id
          ) p
          LEFT JOIN media_assets m ON m.url = p.url
          WHERE p.url <> '' AND (
            (m.exposure IN ('SAFE', 'SUGGESTIVE') AND (
              m.moderation_status = 'MANUAL' OR
              (m.moderation_status = 'DONE' AND
               COALESCE(NULLIF(m.violations, '')::jsonb #>> '{decision,nsfw}', 'false') = 'false')
            ))
            OR (
              NOT a.is_nsfw AND NOT c.nsfw_all_articles
              AND (m.id IS NULL OR (m.exposure = 'UNREVIEWED' AND m.moderation_status = 'NONE'))
              AND COALESCE((
                SELECT j.status FROM moderation_jobs j WHERE j.article_id = a.id
                ORDER BY j.id DESC LIMIT 1
              ), 'SKIPPED') = 'SKIPPED'
            )
          )
        ) images
        WHERE a.coser_id = c.id AND a.status = 'PUBLISHED'
          AND NOT (a.list_require_login OR a.require_login OR a.require_follow
                   OR a.require_payment OR a.require_membership)
          AND (images.cover IS NOT NULL OR images.photo IS NOT NULL)
        ORDER BY a.created_at DESC, a.id DESC LIMIT 1
      ) source
      WHERE (${coserId}::bigint IS NULL OR c.id = ${coserId}::bigint)
        AND (NULLIF(trim(c.avatar), '') IS NULL OR NULLIF(trim(c.cover), '') IS NULL)
    )
    UPDATE categories c SET
      avatar = CASE WHEN NULLIF(trim(c.avatar), '') IS NULL THEN COALESCE(s.photo, s.cover) ELSE c.avatar END,
      cover = CASE WHEN NULLIF(trim(c.cover), '') IS NULL THEN COALESCE(s.cover, s.photo) ELSE c.cover END,
      updated_at = now()
    FROM sources s WHERE c.id = s.id
      AND (NULLIF(trim(c.avatar), '') IS NULL OR NULLIF(trim(c.cover), '') IS NULL)
  `;
  if (count) await Promise.all([cacheInvalidate('coser'), cacheInvalidate('article:')]);
  return count;
}

export async function autoFillCoserImages(db: Db, coserId: bigint | null): Promise<void> {
  if (!coserId) return;
  try {
    await fillCoserImages(db, coserId);
  } catch (error) {
    console.warn('[coser] 自动补图失败', coserId, error);
  }
}
