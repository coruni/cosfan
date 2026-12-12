/**
 * 审核队列。
 *
 * 发布文章时只做一件事：往 moderation_jobs 表塞一条 PENDING（毫秒级，不阻塞），
 * 真正的 HTTP 审核由后台 worker 异步消费（见 worker.ts）。
 *
 * 这样即使 openmoderate 挂掉、响应很慢，也绝不会拖慢/搞挂发布请求。
 */
import { getDb } from '../db/client';
import { env } from '../env';
import { isModerationConfigured } from './client';

export interface EnqueueResult {
  ok: boolean;
  jobId?: number;
  skipped?: boolean;
  message?: string;
}

/**
 * 入队一条文章审核任务。
 *
 * - 审核未配置 → 不建任务，返回 skipped（发布流程完全不受影响）
 * - 同一篇文章已有 PENDING/RUNNING 任务 → 复用，不重复堆任务
 *   （文章被反复编辑保存时，避免队列里堆一串过期的审核）
 */
export async function enqueueArticleModeration(articleId: number): Promise<EnqueueResult> {
  if (!isModerationConfigured()) {
    return { ok: true, skipped: true, message: '未配置审核服务，已跳过' };
  }

  const db = getDb();
  if (!db || !articleId) return { ok: false, message: '数据库不可用' };

  try {
    const existing = await db.moderationJob.findFirst({
      where: {
        articleId: BigInt(articleId),
        status: { in: ['PENDING', 'RUNNING'] },
      },
      orderBy: { id: 'desc' },
    });
    if (existing) {
      return { ok: true, jobId: Number(existing.id), message: '已存在待审核任务' };
    }

    const job = await db.moderationJob.create({
      data: {
        articleId: BigInt(articleId),
        kind: 'ARTICLE',
        status: 'PENDING',
        runAt: new Date(),
      },
    });
    return { ok: true, jobId: Number(job.id) };
  } catch (error) {
    // 入队失败不能影响发布主流程
    console.warn('[moderation] 入队失败', articleId, error);
    return { ok: false, message: '入队失败' };
  }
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
