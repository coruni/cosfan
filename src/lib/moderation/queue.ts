/**
 * 审核队列。
 *
 * 发布文章时只做一件事：往 moderation_jobs 表塞一条 PENDING（毫秒级，不阻塞），
 * 真正的 HTTP 审核由后台 worker 异步消费（见 worker.ts）。
 *
 * 这样即使 nsfwpy 挂掉、响应很慢，也绝不会拖慢/搞挂发布请求。
 */
import { getDb } from '../db/client';
import { env } from '../env';
import { isModerationConfigured } from './client';

export interface EnqueueResult {
  ok: boolean;
  jobId?: number;
  skipped?: boolean;
  alreadyQueued?: boolean;
  message?: string;
}

/**
 * 入队一条文章审核任务。
 *
 * - 审核未配置 → 不建任务，返回 skipped（发布流程完全不受影响）
 * - 同一篇文章已有 PENDING 任务 → 复用，不重复堆任务
 * - 已有 RUNNING 任务 → **不复用，另建一条 PENDING**：正在跑的任务读取的是旧快照，
 *   若文章在运行期间被修改（新增/替换图片），必须靠这条后续任务补审。
 *   （worker 间是串行消费的，PENDING 任务会在当前任务结束后按最新内容执行）
 */
export async function enqueueArticleModeration(
  articleId: number | bigint,
  unreviewedOnly = false,
): Promise<EnqueueResult> {
  if (!isModerationConfigured()) {
    return { ok: true, skipped: true, message: '未配置审核服务，已跳过' };
  }

  const db = getDb();
  if (!db || !articleId) return { ok: false, message: '数据库不可用' };

  try {
    const id = BigInt(articleId);
    return await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM articles WHERE id = ${id} FOR UPDATE`;
      const existing = await tx.moderationJob.findFirst({
        where: {
          articleId: id,
          status: unreviewedOnly ? { in: ['PENDING', 'RUNNING'] } : 'PENDING',
        },
        orderBy: [{ status: 'asc' }, { id: 'desc' }],
      });
      if (existing) {
        let reused = true;
        if (!unreviewedOnly && existing.kind === 'ARTICLE_RETRY') {
          const upgraded = await tx.moderationJob.updateMany({
            where: { id: existing.id, status: 'PENDING' },
            data: { kind: 'ARTICLE', result: null, attempts: 0, runAt: new Date(), error: null },
          });
          reused = upgraded.count === 1;
        }
        if (reused) {
          return { ok: true, alreadyQueued: true, jobId: Number(existing.id), message: '审核任务已在队列中' };
        }
      }

      const job = await tx.moderationJob.create({
        data: {
          articleId: id,
          kind: unreviewedOnly ? 'ARTICLE_RETRY' : 'ARTICLE',
          status: 'PENDING',
          runAt: new Date(),
        },
      });
      return { ok: true, jobId: Number(job.id) };
    });
  } catch (error) {
    // 入队失败不能影响发布主流程
    console.warn('[moderation] 入队失败', articleId, error);
    return { ok: false, message: '入队失败' };
  }
}

/** 按文章实际引用的封面和图集找未审图，共用同一图片的文章分别入队。 */
export async function enqueueUnreviewedGalleries() {
  const db = getDb();
  if (!db || !isModerationConfigured()) return null;

  const articles = await db.$queryRaw<Array<{ id: bigint }>>`
    WITH article_media AS (
      SELECT id AS article_id, cover AS url FROM articles WHERE cover IS NOT NULL AND cover <> ''
      UNION ALL
      SELECT article_id, url FROM article_images WHERE url <> ''
    )
    SELECT DISTINCT refs.article_id AS id
    FROM article_media refs
    LEFT JOIN media_assets media ON media.url = refs.url
    WHERE media.id IS NULL OR (
      NOT media.is_baked
      AND media.moderation_status <> 'MANUAL'
      AND (media.exposure = 'UNREVIEWED' OR media.moderation_status <> 'DONE')
    )
    ORDER BY id
  `;
  const result = { queued: 0, alreadyQueued: 0, failed: 0 };
  for (const article of articles) {
    const entry = await enqueueArticleModeration(article.id, true);
    if (!entry.ok) result.failed++;
    else if (entry.alreadyQueued) result.alreadyQueued++;
    else result.queued++;
  }
  return result;
}

/** 队列统计（后台概览 / 健康检查用） */
export async function moderationQueueStats(): Promise<Record<string, number>> {
  const db = getDb();
  if (!db) return {};
  try {
    const rows = await db.moderationJob.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const row of rows) out[row.status] = row._count._all;
    return out;
  } catch {
    return {};
  }
}

export { env as moderationEnv };
