import type { Prisma } from '@/generated/prisma/client';
import { createHash } from 'node:crypto';

type Asset = { id: bigint; url: string; size: number | null; owner: bigint | null; external: boolean; parent: bigint | null };

/** A null scope scans the library. This step never changes ownership or deletes files. */
async function scanMedia(tx: Prisma.TransactionClient, urls: string[] | null) {
  // A media row has only one owner even when many articles use it. Include both
  // directions of the baked relation so a surviving original keeps its previews.
  const assets = await tx.$queryRaw<Asset[]>`
    WITH RECURSIVE scope AS (SELECT ${urls === null ? null : JSON.stringify(urls)}::jsonb AS urls),
    family AS (
      SELECT id, url, size, article_id, baked_from_id FROM media_assets
      WHERE CASE WHEN (SELECT urls FROM scope) IS NULL THEN article_id IS NULL
        ELSE url IN (SELECT jsonb_array_elements_text(urls) FROM scope) END
      UNION
      SELECT m.id, m.url, m.size, m.article_id, m.baked_from_id
      FROM media_assets m JOIN family f ON m.baked_from_id = f.id OR m.id = f.baked_from_id
    ), refs AS (
      SELECT url, article_id FROM article_images
      UNION ALL SELECT url, article_id FROM media_assets WHERE article_id IS NOT NULL
      UNION ALL SELECT cover, id FROM articles WHERE cover IS NOT NULL
      UNION ALL SELECT url, article_id FROM downloads
      UNION ALL SELECT avatar, NULL FROM users
      UNION ALL SELECT unnest(ARRAY[avatar, cover, background]), NULL FROM categories
      UNION ALL SELECT unnest(ARRAY[avatar, cover, background]), NULL FROM works
      UNION ALL SELECT unnest(ARRAY[avatar, background]), NULL FROM characters
      UNION ALL SELECT image, NULL FROM banners
    ), paths AS (
      SELECT id, article_id, split_part(split_part(trim(url), '?', 1), '#', 1) AS path FROM (
        SELECT NULL::bigint AS id, article_id, url FROM refs WHERE url IS NOT NULL
        UNION ALL SELECT id, NULL, url FROM family
      ) all_urls
    ), normalized AS (
      SELECT id, article_id, CASE WHEN strpos(path, '/uploads/') > 0
        THEN substr(path, strpos(path, '/uploads/')) ELSE path END AS url
      FROM paths
    ), owners AS (
      SELECT f.id, min(r.article_id) AS owner FROM normalized f
      JOIN normalized r ON f.url = r.url AND r.id IS NULL
      WHERE f.id IS NOT NULL GROUP BY f.id
    )
    SELECT f.id, f.url, f.size, f.baked_from_id AS parent,
      coalesce(f.article_id, o.owner, (SELECT a.id FROM articles a
        WHERE strpos(a.content, f.url) > 0 OR strpos(a.summary, f.url) > 0 LIMIT 1)) AS owner,
      (o.id IS NOT NULL
       OR EXISTS (SELECT FROM configs WHERE strpos(value, f.url) > 0)) AS external
    FROM family f LEFT JOIN owners o ON o.id = f.id
  `;

  const byId = new Map(assets.map(a => [a.id, a]));
  const children = new Map<bigint, Asset[]>();
  for (const asset of assets) {
    if (asset.parent === null) continue;
    const list = children.get(asset.parent) ?? [];
    list.push(asset);
    children.set(asset.parent, list);
  }
  const keep = new Set<bigint>();
  const reassign = new Map<bigint, bigint[]>();
  const queue = assets.filter(a => a.owner !== null || a.external);
  for (const asset of queue) {
    if (keep.has(asset.id)) continue;
    keep.add(asset.id);
    if (asset.owner !== null) {
      const ids = reassign.get(asset.owner) ?? [];
      ids.push(asset.id);
      reassign.set(asset.owner, ids);
    }
    const parent = asset.parent === null ? undefined : byId.get(asset.parent);
    for (const linked of [...(children.get(asset.id) ?? []), ...(parent ? [parent] : [])]) {
      if (keep.has(linked.id)) continue;
      linked.owner ??= asset.owner;
      queue.push(linked);
    }
  }
  return { reassign, unused: assets.filter(a => !keep.has(a.id)) };
}

async function deleteRecords(tx: Prisma.TransactionClient, unused: Asset[]) {
  for (let i = 0; i < unused.length; i += 1000) {
    const ids = unused.slice(i, i + 1000).map(a => a.id);
    const result = await tx.mediaAsset.deleteMany({ where: { id: { in: ids }, articleId: null } });
    if (result.count !== ids.length) throw new Error('Media references changed during cleanup');
  }
}

/** Called after the article and cascading relations are gone, inside the same transaction. */
export async function pruneArticleMedia(tx: Prisma.TransactionClient, urls: string[]) {
  if (!urls.length) return [];
  const { reassign, unused } = await scanMedia(tx, urls);
  for (const [articleId, ids] of reassign) {
    await tx.mediaAsset.updateMany({ where: { id: { in: ids }, articleId: null }, data: { articleId } });
  }
  await deleteRecords(tx, unused);
  return unused;
}

export async function previewOrphans(tx: Prisma.TransactionClient) {
  const { unused } = await scanMedia(tx, null);
  const digest = createHash('sha256');
  let bytes = 0;
  for (const asset of unused.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    digest.update(JSON.stringify([String(asset.id), asset.url, asset.size]));
    bytes += asset.size ?? 0;
  }
  return { unused, count: unused.length, bytes, snapshot: digest.digest('hex') };
}

export async function pruneOrphans(tx: Prisma.TransactionClient, snapshot: string) {
  const current = await previewOrphans(tx);
  if (current.snapshot !== snapshot) return null;
  await deleteRecords(tx, current.unused);
  return current.unused;
}
