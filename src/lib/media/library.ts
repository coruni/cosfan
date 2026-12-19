/**
 * 媒体库服务层：登记、查询、状态维护。
 *
 * 媒体资产统一以 url 为唯一键（uploads 下的相对路径唯一）。
 * - 上传时登记（uploadFile）
 * - 文章保存时把封面/图集登记并回链 articleId
 * - 审核 worker 审核完某张图后回填暴露等级
 * - 后台可手动改暴露等级 / 切换烘焙标记
 */
import { cacheInvalidate } from '../cache';
import { getDb } from '../db/client';
import { enqueueArticleModeration } from '../moderation/queue';
import type { Prisma } from '@/generated/prisma/client';
import {
  decideExposure,
  isNsfwLevel,
  storedExposure,
  violationSnapshot,
  type ModerationOptions,
} from './exposure';
import type { ModerationViolation } from '../moderation/client';

export interface RegisterMediaInput {
  url: string;
  filename?: string;
  mime?: string;
  size?: number;
  width?: number;
  height?: number;
  role?: 'COVER' | 'GALLERY' | 'AVATAR' | 'OTHER';
  articleId?: number | null;
  /** 上传原文件字节的 SHA-256，用于内容去重（见 findMediaByHash） */
  contentHash?: string;
}

/**
 * 按内容 hash 查已存在的媒体，命中则返回其 url —— 用于上传去重：
 * 同一份原图重复上传时直接复用旧地址，跳过压缩与落盘。
 * hash 为 null 的历史记录不参与（PostgreSQL 唯一索引允许多个 NULL）。
 */
export async function findMediaByHash(contentHash: string): Promise<string | null> {
  const db = getDb();
  if (!db || !contentHash) return null;
  try {
    const row = await db.mediaAsset.findUnique({
      where: { contentHash },
      select: { url: true },
    });
    return row?.url ?? null;
  } catch (error) {
    console.warn('[media] 按 hash 查重失败', error);
    return null;
  }
}

/**
 * 登记一张图片（已存在则更新元数据，不覆盖人工设置过的暴露等级/烘焙标记）。
 * 幂等：上传重复、文章反复保存都不会产生重复记录。
 */
export async function registerMediaAsset(input: RegisterMediaInput): Promise<number | null> {
  const db = getDb();
  if (!db || !input.url) return null;

  const articleId = input.articleId ? BigInt(input.articleId) : null;
  const base = {
    ...(input.contentHash ? { contentHash: input.contentHash } : {}),
    ...(input.filename !== undefined ? { filename: input.filename } : {}),
    ...(input.mime !== undefined ? { mime: input.mime } : {}),
    ...(input.size !== undefined ? { size: input.size } : {}),
    ...(input.width !== undefined ? { width: input.width } : {}),
    ...(input.height !== undefined ? { height: input.height } : {}),
    ...(input.role !== undefined ? { role: input.role } : {}),
    ...(articleId !== null ? { articleId } : {}),
  };

  try {
    const row = await db.mediaAsset.upsert({
      where: { url: input.url },
      create: { url: input.url, ...base },
      // 更新时不碰 exposure / isBaked / bakedFromId（用户/审核维护的字段）
      update: base,
      select: { id: true },
    });
    return Number(row.id);
  } catch (error) {
    console.warn('[media] 登记失败', input.url, error);
    return null;
  }
}

/** 按 url 批量登记（文章封面 + 图集用）；分小批并发 upsert，避免大图集串行拖慢且保证 await 完成 */
export async function registerMediaBatch(
  urls: Array<{ url: string; role: 'COVER' | 'GALLERY' }>,
  articleId: number,
): Promise<void> {
  const items = urls.filter((item) => item.url);
  const CHUNK = 10;
  for (let i = 0; i < items.length; i += CHUNK) {
    await Promise.all(
      items
        .slice(i, i + CHUNK)
        .map((item) => registerMediaAsset({ url: item.url, role: item.role, articleId })),
    );
  }
}

/**
 * 审核完单张图后回填暴露等级（options 为后台可调的审核精度参数）。
 * scores 为 nsfwpy 返回的 类别→概率；命中类别快照另存 violations。
 * 用 upsert：即使媒体登记还没跑完/失败，也能补建记录并写入 DONE，避免页面一直显示未审。
 */
interface ReviewSnapshot {
  scores: Record<string, number>;
  detections?: Record<string, number>;
  detectorFailed: boolean;
  options: Partial<ModerationOptions>;
  decision: ReturnType<typeof decideExposure>;
  violations: ModerationViolation[];
}

export async function applyModerationToMedia(
  url: string,
  scores: Record<string, number>,
  options: Partial<ModerationOptions> = {},
  articleId?: number,
  nsfwLabels: string[] = [],
  detections?: Record<string, number>,
  detectorFailed = false,
) {
  const db = getDb();
  if (!db || !url) return null;
  const decision = decideExposure(scores, options, nsfwLabels, detections);
  const snapshot: ReviewSnapshot = {
    scores,
    detections,
    detectorFailed,
    options,
    decision,
    violations: violationSnapshot(scores, options),
  };
  const patch = {
    exposure: decision.exposure,
    exposureScore: decision.score,
    moderationStatus: 'DONE',
    violations: JSON.stringify(snapshot),
  };
  return db.$transaction(async (tx) => {
    await tx.mediaAsset.createMany({
      data: [{ url, ...patch, articleId: articleId ? BigInt(articleId) : null }],
      skipDuplicates: true,
    });
    const updated = await tx.mediaAsset.updateMany({
      where: { url, moderationStatus: { not: 'MANUAL' } },
      data: patch,
    });
    if (updated.count) return { ...decision, manual: false };
    const row = await tx.mediaAsset.findUniqueOrThrow({ where: { url }, select: { exposure: true } });
    const exposure = storedExposure(row.exposure);
    return { exposure, score: 0, winner: 'MANUAL', nsfw: isNsfwLevel(exposure), manual: true };
  });
}

// ---------------------------------------------------------------- 查询

export interface MediaListQuery {
  page?: number;
  limit?: number;
  exposure?: string;
  baked?: string; // '1' 只烘焙图 / '0' 只原图 / '' 全部
  keyword?: string;
  role?: string;
}

export interface MediaItem {
  id: number;
  url: string;
  filename: string | null;
  mime: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  role: string;
  articleId: number | null;
  articleTitle: string | null;
  isBaked: boolean;
  bakedFromId: number | null;
  exposure: string;
  exposureScore: number | null;
  moderationStatus: string;
  violations: ModerationViolation[] | null;
  review: ReviewSnapshot | null;
  createdAt: string | null;
}

function toItem(row: Record<string, unknown>): MediaItem {
  let review: ReviewSnapshot | null = null;
  let violations: ModerationViolation[] | null = null;
  if (typeof row.violations === 'string') {
    try {
      const data = JSON.parse(row.violations);
      if (Array.isArray(data)) violations = data;
      else if (data?.scores && data?.decision && data?.options) {
        review = data;
        violations = data.violations;
      }
    } catch {
      violations = null;
    }
  }
  const article = row.article as { id?: bigint; title?: string } | null | undefined;
  return {
    id: Number(row.id),
    url: String(row.url ?? ''),
    filename: (row.filename as string) ?? null,
    mime: (row.mime as string) ?? null,
    size: row.size != null ? Number(row.size) : null,
    width: row.width != null ? Number(row.width) : null,
    height: row.height != null ? Number(row.height) : null,
    role: String(row.role ?? 'GALLERY'),
    articleId:
      article?.id != null ? Number(article.id) : row.articleId != null ? Number(row.articleId) : null,
    articleTitle: article?.title ?? null,
    isBaked: Boolean(row.isBaked),
    bakedFromId: row.bakedFromId != null ? Number(row.bakedFromId) : null,
    exposure: storedExposure(row.exposure),
    exposureScore: row.exposureScore != null ? Number(row.exposureScore) : null,
    moderationStatus: String(row.moderationStatus ?? 'NONE'),
    violations,
    review,
    createdAt: row.createdAt ? new Date(row.createdAt as string).toISOString() : null,
  };
}

export async function listMedia(
  query: MediaListQuery,
): Promise<{ data: MediaItem[]; meta: { total: number; page: number; limit: number } }> {
  const db = getDb();
  const limit = Math.min(Math.max(Number(query.limit) || 24, 1), 100);
  const page = Math.max(Number(query.page) || 1, 1);
  if (!db) return { data: [], meta: { total: 0, page, limit } };

  const where: Prisma.MediaAssetWhereInput = {};
  if (query.exposure) where.exposure = storedExposure(query.exposure) === 'PARTIAL'
    ? { in: ['PARTIAL', 'REVIEW'] } : query.exposure;
  if (query.baked === '1') where.isBaked = true;
  else if (query.baked === '0') where.isBaked = false;
  if (query.role) where.role = query.role;
  const keyword = query.keyword?.trim();
  if (keyword) {
    const idText = keyword.replace(/^#/, '');
    const articleId = /^\d{1,19}$/.test(idText) ? BigInt(idText) : null;
    const match = { contains: keyword.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
    const articles = await db.article.findMany({
      where: {
        OR: [
          { title: match },
          ...(articleId !== null && articleId <= 9223372036854775807n ? [{ id: articleId }] : []),
        ],
      },
      select: { cover: true, images: { select: { url: true } } },
    });
    // URL 是实际引用。同一张图可能被多篇文章使用，media_assets.article_id 只能记录一篇。
    const urls = new Set<string>();
    for (const article of articles) {
      if (article.cover) urls.add(article.cover);
      for (const image of article.images) urls.add(image.url);
    }

    where.OR = [{ url: match }, { filename: match }];
    if (urls.size > 0) {
      const articleUrls = { in: [...urls] };
      where.OR.push({ url: articleUrls }, { bakedFrom: { is: { url: articleUrls } } });
    }
  }

  const [rows, total] = await Promise.all([
    db.mediaAsset.findMany({
      where,
      include: { article: { select: { id: true, title: true } } },
      orderBy: { id: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    db.mediaAsset.count({ where }),
  ]);

  return {
    data: rows.map((r) => toItem(r as unknown as Record<string, unknown>)),
    meta: { total, page, limit },
  };
}

export async function getMedia(id: number): Promise<MediaItem | null> {
  const db = getDb();
  if (!db || !id) return null;
  const row = await db.mediaAsset.findUnique({
    where: { id: BigInt(id) },
    include: { article: { select: { id: true, title: true } } },
  });
  return row ? toItem(row as unknown as Record<string, unknown>) : null;
}

/** 更新暴露等级 / 烘焙标记 */
export async function updateMedia(
  id: number,
  data: { exposure?: string; isBaked?: boolean; bakedFromId?: number | null },
): Promise<boolean> {
  const db = getDb();
  if (!db || !id) return false;
  const patch: Record<string, unknown> = {};
  if (data.exposure !== undefined) {
    patch.exposure = data.exposure;
    patch.exposureScore = null;
    patch.moderationStatus = data.exposure === 'UNREVIEWED' ? 'NONE' : 'MANUAL';
  }
  if (data.isBaked !== undefined) patch.isBaked = data.isBaked;
  if (data.bakedFromId !== undefined) {
    patch.bakedFromId = data.bakedFromId ? BigInt(data.bakedFromId) : null;
  }
  if (Object.keys(patch).length === 0) return false;
  try {
    const { url } = await db.mediaAsset.update({
      where: { id: BigInt(id) }, data: patch, select: { url: true },
    });
    if (data.exposure !== undefined) {
      await cacheInvalidate('article:');
      const articles = await db.article.findMany({
        where: {
          status: { in: ['PUBLISHED', 'PENDING'] },
          OR: [{ cover: url }, { images: { some: { url } } }],
        },
        select: { id: true },
      });
      for (const article of articles) await enqueueArticleModeration(Number(article.id));
    }
    return true;
  } catch (error) {
    console.warn('[media] 更新失败', id, error);
    return false;
  }
}

export async function deleteMedia(id: number): Promise<boolean> {
  const db = getDb();
  if (!db || !id) return false;
  try {
    await db.mediaAsset.delete({ where: { id: BigInt(id) } });
    return true;
  } catch {
    return false;
  }
}

/** 媒体库统计：按暴露等级 + 烘焙 / 总数 */
export async function mediaStats(): Promise<{
  total: number;
  baked: number;
  original: number;
  byExposure: Record<string, number>;
}> {
  const db = getDb();
  if (!db) return { total: 0, baked: 0, original: 0, byExposure: {} };
  try {
    const [total, baked, grouped] = await Promise.all([
      db.mediaAsset.count(),
      db.mediaAsset.count({ where: { isBaked: true } }),
      db.mediaAsset.groupBy({ by: ['exposure'], _count: { _all: true } }),
    ]);
    const byExposure: Record<string, number> = {};
    for (const g of grouped) {
      const level = storedExposure(g.exposure);
      byExposure[level] = (byExposure[level] ?? 0) + g._count._all;
    }
    return { total, baked, original: total - baked, byExposure };
  } catch {
    return { total: 0, baked: 0, original: 0, byExposure: {} };
  }
}

/** 后台媒体页所需的一次性数据（列表 + 统计） */
export async function mediaPageData(query: MediaListQuery): Promise<{
  list: { data: MediaItem[]; meta: { total: number; page: number; limit: number } };
  stats: { total: number; baked: number; original: number; byExposure: Record<string, number> };
}> {
  const [list, stats] = await Promise.all([listMedia(query), mediaStats()]);
  return { list, stats };
}
