import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { listMedia, updateMedia, deleteMedia, getMedia, mediaStats, EXPOSURE_LEVELS } from '@/lib/media';
import { enqueueBake, ensureBakedBatch, bakeCoverageStats, isBakeEligible, isExposureJudged, loadBlurThreshold, isNsfwLevel } from '@/lib/media';
import { getDb } from '@/lib/db/client';
import { previewOrphans, pruneOrphans } from '@/lib/media/prune';
import { removeStoredImages } from '@/lib/storage';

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

  if (action === 'previewOrphans' || action === 'clearOrphans') {
    const db = getDb();
    const zh = localeOf(context, body) === 'zh';
    if (!db) return json({ ok: false, message: t('admin.operationFailed') }, 503);
    if (!context.request.headers.get('content-type')?.startsWith('application/json') ||
      context.request.headers.get('sec-fetch-site') === 'cross-site') {
      return json({ ok: false, message: t('admin.unauthorized') }, 403);
    }
    try {
      if (action === 'previewOrphans') {
        const { count, bytes, snapshot } = await previewOrphans(db);
        return json({ ok: true, count, bytes, snapshot });
      }
      const snapshot = body.snapshot;
      if (body.confirm !== true || typeof snapshot !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot)) {
        return json({ ok: false, message: t('admin.operationFailed') }, 422);
      }
      const removed = await db.$transaction(tx => pruneOrphans(tx, snapshot), {
        isolationLevel: 'Serializable', timeout: 60000,
      });
      if (!removed) return json({ ok: false, message: zh
        ? '待清理的媒体已变化，请重新扫描。' : 'The media selection changed. Scan again.' }, 409);
      const failed = await removeStoredImages(removed);
      return json({ ok: true, count: removed.length, failed });
    } catch (error) {
      console.error('[media] orphan cleanup failed', error);
      return json({ ok: false, message: t('admin.operationFailed') }, 500);
    }
  }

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

  // 重建/补齐烘焙模糊图：{ _action:'rebake', ids?: number[], force?: boolean }
  // 只烤「已判定暴露等级」的图：UNREVIEWED 不知道该模糊到什么程度，一律跳过，
  // 等审核判完再补（审核 worker 会直接生成）。
  //
  // force = true：连**已有的**烘焙图一起重做（原地覆盖，URL 不变）。
  // 模糊参数（content_blur_sigma / pixelate / quality）改了之后必须用 force 重做才生效。
  if (action === 'rebake') {
    const db = getDb();
    if (!db) return json({ ok: false, message: '数据库不可用' }, 400);
    const threshold = await loadBlurThreshold();
    if (threshold === 'OFF') return json({ ok: false, message: '烘焙模糊已关闭' }, 400);
    const force = body.force === true || body.force === 'true';

    const rowSelect = { url: true, articleId: true, exposure: true } as const;
    let targets: Array<{ url: string; articleId: number | null }> = [];
    let unreviewed = 0;

    if (Array.isArray(body.ids) && body.ids.length > 0) {
      const ids = (body.ids as unknown[]).map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0);
      // force 时不过滤 isBaked：已有烘焙图也要挑出来重做
      const rows = await db.mediaAsset.findMany({
        where: { id: { in: ids.map((n) => BigInt(n)) }, ...(force ? {} : { isBaked: false }) },
        select: rowSelect,
      });
      // 指定 id = 强制烘焙（不要求达到当前阈值），但仍必须已有判定等级
      const judged = rows.filter((r) => isExposureJudged(r.exposure));
      unreviewed = rows.length - judged.length;
      targets = judged.map((r) => ({ url: r.url, articleId: r.articleId ? Number(r.articleId) : null }));
    } else if (force) {
      // 全量重做：所有「已判定」的**原图**（含已有烘焙图的原图）
      const rows = await db.mediaAsset.findMany({ where: { isBaked: false }, select: rowSelect });
      const judged = rows.filter((r) => isExposureJudged(r.exposure));
      unreviewed = rows.length - judged.length;
      targets = judged.map((r) => ({ url: r.url, articleId: r.articleId ? Number(r.articleId) : null }));
    } else {
      // 全量补齐：所有未烘焙、已判定且达到阈值的原图
      const rows = await db.mediaAsset.findMany({ where: { isBaked: false }, select: rowSelect });
      const judged = rows.filter((r) => isExposureJudged(r.exposure));
      unreviewed = rows.length - judged.length;
      targets = judged
        .filter((r) => isBakeEligible(r.exposure, threshold))
        .map((r) => ({ url: r.url, articleId: r.articleId ? Number(r.articleId) : null }));
    }

    const skippedNote = unreviewed > 0 ? `（跳过 ${unreviewed} 张未判定图）` : '';
    if (targets.length === 0) {
      return json({ ok: true, message: `没有需要烘焙的图片${skippedNote}`, baked: 0, skippedUnreviewed: unreviewed });
    }
    const result = await ensureBakedBatch(targets, threshold, { force });
    let baked = 0;
    for (const r of result.values()) if (r.ok) baked += 1;
    return json({
      ok: true,
      message: `${force ? '已重做' : '已烘焙'} ${baked}/${targets.length} 张${skippedNote}`,
      baked,
      total: targets.length,
      skippedUnreviewed: unreviewed,
      forced: force,
    });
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
    if (ok && isNsfwLevel(exposure)) {
      const item = await getMedia(id);
      if (item && !item.isBaked) void enqueueBake(item.url, item.articleId);
    }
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
