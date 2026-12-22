import { cacheInvalidate } from '../cache';
import type { Db } from './client';

/** null 仅用于管理员全量补图。按 Coser 取最新一篇有可用图片的公开文章。 */
export async function fillCoserImages(db: Db, coserId: bigint | null): Promise<number> {
  const count = await db.$executeRaw`
    WITH sources AS (
      SELECT c.id, source.cover, source.photo
      FROM categories c
      CROSS JOIN LATERAL (
        SELECT NULLIF(trim(a.cover), '') AS cover, first_image.photo
        FROM articles a
        LEFT JOIN LATERAL (
          SELECT trim(i.url) AS photo FROM article_images i
          WHERE i.article_id = a.id AND trim(i.url) <> ''
          ORDER BY i.sort, i.id LIMIT 1
        ) first_image ON true
        WHERE a.coser_id = c.id AND a.status = 'PUBLISHED'
          AND NOT (a.is_nsfw OR a.list_require_login OR a.require_login OR a.require_follow
                   OR a.require_payment OR a.require_membership)
          AND (NULLIF(trim(a.cover), '') IS NOT NULL OR first_image.photo IS NOT NULL)
          AND COALESCE((
            SELECT j.status FROM moderation_jobs j WHERE j.article_id = a.id
            ORDER BY j.id DESC LIMIT 1
          ), 'SKIPPED') IN ('DONE', 'SKIPPED')
        ORDER BY a.created_at DESC, a.id DESC LIMIT 1
      ) source
      WHERE (${coserId}::bigint IS NULL OR c.id = ${coserId}::bigint)
        AND NOT c.nsfw_all_articles
        AND (NULLIF(trim(c.avatar), '') IS NULL OR NULLIF(trim(c.cover), '') IS NULL)
    )
    UPDATE categories c SET
      avatar = CASE WHEN NULLIF(trim(c.avatar), '') IS NULL THEN COALESCE(s.photo, s.cover) ELSE c.avatar END,
      cover = CASE WHEN NULLIF(trim(c.cover), '') IS NULL THEN COALESCE(s.cover, s.photo) ELSE c.cover END,
      updated_at = now()
    FROM sources s WHERE c.id = s.id AND NOT c.nsfw_all_articles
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
