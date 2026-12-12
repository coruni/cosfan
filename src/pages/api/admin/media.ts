import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { listMedia, updateMedia, deleteMedia, getMedia, mediaStats, EXPOSURE_LEVELS } from '@/lib/media';
import { ensureBakedBatch, bakeCoverageStats, isBakeEligible, loadBlurThreshold } from '@/lib/media';
import { getDb } from '@/lib/db/client';

export const prerender = false;

/**
 * 后台媒体管理接口：POST /api/admin/media
 *   _action=list    { page, limit, exposure, baked, keyword } → 列表
 *   _action=get     { id }                                    → 单条
 *   _action=stats                                             → 统计
 *   _action=setExposure { id, exposure }                      → 改暴露等级
 *   _action=setBaked    { id, isBaked, bakedFromId? }         → 改烘焙标记
 *   _action=delete      { id }                                → 删除记录
 */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));

  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: t('admin.unauthorized') }, 403);
  }

  const action = String(body._action ?? 'list');

  if (action === 'list') {
    const list = await listMedia({
      page: Number(body.page) || 1,
      limit: Number(body.limit) || 24,
      exposure: body.exposure ? String(body.exposure) : undefined,
      baked: body.baked !== undefined ? String(body.baked) : undefined,
      keyword: body.keyword ? String(body.keyword) : undefined,
      role: body.role ? String(body.role) : undefined,
    });
    return json({ ok: true, ...list });
  }

  if (action === 'stats') {
    const [stats, bake] = await Promise.all([mediaStats(), bakeCoverageStats()]);
    return json({ ok: true, stats, bake });
  }

  // 重建/补齐烘焙模糊图：{ _action:'rebake', ids?: number[], onlyPending?: boolean }
  if (action === 'rebake') {
    const db = getDb();
    if (!db) return json({ ok: false, message: '数据库不可用' }, 400);
    const threshold = await loadBlurThreshold();
    if (threshold === 'OFF') return json({ ok: false, message: '烘焙模糊已关闭' }, 400);

    let targets: Array<{ url: string; articleId: number | null; exposure: string }> = [];
    if (Array.isArray(body.ids) && body.ids.length > 0) {
      const ids = (body.ids as unknown[]).map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
      const rows = await db.mediaAsset.findMany({
        where: { id: { in: ids.map((n) => BigInt(n)) }, isBaked: false },
        select: { url: true, articleId: true, exposure: true },
      });
      targets = rows.map((r) => ({ url: r.url, articleId: r.articleId ? Number(r.articleId) : null, exposure: r.exposure }));
    } else {
      // 全量补齐：所有未烘焙、且达到阈值的原图
      const rows = await db.mediaAsset.findMany({
        where: { isBaked: false },
        select: { url: true, articleId: true, exposure: true },
      });
      targets = rows
        .filter((r) => isBakeEligible(r.exposure, threshold))
        .map((r) => ({ url: r.url, articleId: r.articleId ? Number(r.articleId) : null, exposure: r.exposure }));
    }

    if (targets.length === 0) return json({ ok: true, message: '没有需要烘焙的图片', baked: 0 });
    const result = await ensureBakedBatch(
      targets.map((t) => ({ url: t.url, articleId: t.articleId })),
      threshold,
    );
    let baked = 0;
    for (const r of result.values()) if (r.ok) baked += 1;
    return json({ ok: true, message: `已烘焙 ${baked}/${targets.length} 张`, baked, total: targets.length });
  }

  const id = Number(body.id);
  if (!Number.isFinite(id) || id <= 0) {
    return json({ ok: false, message: t('admin.operationFailed') }, 422);
  }

  if (action === 'get') {
    const item = await getMedia(id);
    return item ? json({ ok: true, item }) : json({ ok: false, message: '未找到' }, 404);
  }

  if (action === 'setExposure') {
    const exposure = String(body.exposure ?? '');
    if (!(EXPOSURE_LEVELS as readonly string[]).includes(exposure)) {
      return json({ ok: false, message: '非法暴露等级' }, 422);
    }
    const ok = await updateMedia(id, { exposure });
    return ok ? json({ ok: true, message: '已更新暴露等级' }) : json({ ok: false, message: t('admin.operationFailed') }, 400);
  }

  if (action === 'setBaked') {
    const isBaked = Boolean(body.isBaked);
    const bakedFromId = body.bakedFromId ? Number(body.bakedFromId) : null;
    const ok = await updateMedia(id, { isBaked, bakedFromId });
    return ok ? json({ ok: true, message: '已更新烘焙标记' }) : json({ ok: false, message: t('admin.operationFailed') }, 400);
  }

  if (action === 'delete') {
    const ok = await deleteMedia(id);
    return ok ? json({ ok: true, message: t('admin.deleteSuccess') }) : json({ ok: false, message: t('admin.operationFailed') }, 400);
  }

  return json({ ok: false, message: t('admin.operationFailed') }, 400);
}
