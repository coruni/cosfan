import type { Db } from "./db/client";
import { dayKey } from "./foode";
export async function personalFeed(
  db: Db,
  uid: bigint,
  mode: string,
  date: string,
  page: number,
) {
  const days = mode === "month" ? 30 : mode === "week" ? 7 : 1;
  return await db.$queryRaw<
    { id: bigint; title: string; folder: string; seen: boolean }[]
  >`
WITH signals AS (
 SELECT article_id,1 weight FROM browse_histories WHERE user_id=${uid}
 UNION ALL SELECT article_id,3 FROM favorites WHERE user_id=${uid}
 UNION ALL SELECT article_id,2 FROM article_likes WHERE user_id=${uid}
), interests AS (
 SELECT b.id,b.coser_id,b.work_id,b.character_id,s.weight FROM signals s JOIN articles b ON b.id=s.article_id ORDER BY s.weight DESC,b.id DESC LIMIT 80
), ranks AS (
 SELECT label,sum(n::float/(1+(${dayKey()}::date-day))) score FROM foode.metrics WHERE kind='view' AND day>=${dayKey(1 - days)}::date GROUP BY label
)
SELECT a.id,a.title,p.folder,EXISTS(SELECT 1 FROM browse_histories h WHERE h.user_id=${uid} AND h.article_id=a.id) seen
FROM articles a LEFT JOIN foode.preferences p ON p.user_id=${uid} AND p.article_id=a.id
LEFT JOIN categories c ON c.id=a.coser_id LEFT JOIN ranks r ON r.label=a.id::text
WHERE a.status='PUBLISHED' AND NOT a.is_nsfw AND NOT coalesce(c.nsfw_all_articles,false)
AND CASE ${mode}::text
 WHEN 'hidden' THEN p.hidden
 WHEN 'folders' THEN EXISTS(SELECT 1 FROM favorites f WHERE f.user_id=${uid} AND f.article_id=a.id)
 ELSE NOT coalesce(p.hidden,false) AND CASE ${mode}::text
 WHEN 'following' THEN EXISTS(SELECT 1 FROM foode.follows f WHERE f.user_id=${uid} AND f.coser_id=a.coser_id)
 WHEN 'calendar' THEN to_char(a.created_at+interval '8 hours','YYYY-MM-DD')=${date}
 WHEN 'day' THEN r.score IS NOT NULL WHEN 'week' THEN r.score IS NOT NULL WHEN 'month' THEN r.score IS NOT NULL
 ELSE true END END
ORDER BY CASE WHEN ${mode}='folders' THEN p.folder END,
CASE WHEN ${mode}='you' THEN (SELECT coalesce(sum(i.weight),0) FROM interests i WHERE i.coser_id=a.coser_id OR i.work_id=a.work_id OR i.character_id=a.character_id OR EXISTS(SELECT 1 FROM article_tags x JOIN article_tags y USING(tag_id) WHERE x.article_id=i.id AND y.article_id=a.id)) - CASE WHEN EXISTS(SELECT 1 FROM signals s WHERE s.article_id=a.id) THEN 500 ELSE 0 END END DESC,
CASE WHEN ${mode} IN ('day','week','month') THEN r.score WHEN ${mode}='random' THEN random() END DESC,a.created_at DESC,a.id DESC LIMIT 31 OFFSET ${(page - 1) * 30}`;
}
