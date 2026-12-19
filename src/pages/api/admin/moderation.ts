import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { getDb } from '@/lib/db/client';
import { enqueueArticleModeration, enqueueUnreviewedGalleries, moderationQueueStats, isModerationConfigured } from '@/lib/moderation';

export const prerender = false;

/**
 * 后台内容审核运维接口：POST /api/admin/moderation
 *   _action=requeue  body:{articleId}   手动重审某篇文章
 *   _action=stats                         查看队列统计
 *   _action=jobs     body:{articleId?}    查看最近任务
 */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));

  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: t('admin.unauthorized') }, 403);
  }

  const action = String(body._action ?? 'stats');

  if (action === 'stats') {
    const stats = await moderationQueueStats();
    return json({ ok: true, configured: isModerationConfigured(), stats });
  }

  if (action === 'retryUnreviewed') {
    const result = await enqueueUnreviewedGalleries();
    if (!result) return json({ ok: false, message: t('admin.operationFailed') }, 503);
    return json({ ok: true, ...result });
  }

  if (action === 'requeue') {
    if(!isModerationConfigured()) return json({ok:false,message:'未配置 NSFWPY_URL'},503);
    const articleId = Number(body.articleId);
    if (!Number.isFinite(articleId) || articleId <= 0) {
      return json({ ok: false, message: t('admin.operationFailed') }, 422);
    }
    const result = await enqueueArticleModeration(articleId);
    if (!result.ok) {
      return json({ ok: false, message: result.message ?? t('admin.operationFailed') }, 400);
    }
    return json({
      ok: true,
      message: result.skipped ? '审核服务未配置，已跳过' : '已加入审核队列',
      jobId: result.jobId ?? null,
    });
  }

  if (action === 'jobs') {
    const db = getDb();
    if (!db) return json({ ok: false }, 503);
    const articleId = Number(body.articleId);
    const rows = await db.moderationJob.findMany({
      where: Number.isFinite(articleId) && articleId > 0
        ? { articleId: BigInt(articleId) }
        : {},
      orderBy: { id: 'desc' },
      take: 20,
      select: {
        id: true,
        articleId: true,
        status: true,
        attempts: true,
        error: true,
        result: true,
        createdAt: true,
        finishedAt: true,
      },
    });
    return json({
      ok: true,
      jobs: rows.map((r) => ({
        ...r,
        id: Number(r.id),
        articleId: Number(r.articleId),
        result: r.result ? safeParse(r.result) : null,
      })),
    });
  }

  return json({ ok: false, message: t('admin.operationFailed') }, 400);
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
