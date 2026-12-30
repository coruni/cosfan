import {trackRead} from '@/lib/foode';
import { privateGet, privateSet } from '../cache/private';
import { withLease } from '../cache/lease';
import { activeMember, galleryEvent, previewLimit, redeemable } from '../membership';
import { mergeAliases } from '../aliases';
import { articleSearch, characterSearch, workSearch } from '../db/search';
/**
 * 数据访问层：全部走本地 PostgreSQL（Prisma），不再访问上游 HTTP 接口。
 *
 * 设计要点：
 * - 函数签名与之前的上游版本保持一致，页面/接口层无需改动；
 * - 统一把 BigInt / Decimal / Date 映射成 JSON 友好类型（见 mappers.ts）；
 * - 匿名读走缓存，登录态与写操作直连数据库。
 */
import { consumeCode } from '../auth/email';
import { normalizeNewArticleTitle } from '../article-title';
import { articleIndexabilitySelect, isArticleNsfw, isPublicArticle, NSFW_ARTICLE, SFW_ARTICLE } from '../article-visibility';
import { notify, notifyComment, inviteCutoff } from '../community';
import type { z } from 'zod';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { cached, cacheKey, cacheDel, cacheInvalidate } from '../cache';
import { getChannel, loadPaymentConfig } from '../payment';
import { enqueueArticleModeration } from '../moderation';
import { autoFillCoserImages } from '../db/coser-images';
import {
  isNsfwLevel,
  findMediaByHash,
  registerMediaAsset,
  registerMediaBatch,
  resolveBakedMap,
  optimizeUploadImage,
} from '../media';
import { storeImage, removeStoredImages } from '../storage';
import { pruneArticleMedia } from '../media/prune';
import { PAGE_SIZE } from '../constants';
import { getDb } from '../db/client';
import { retiredConfidenceKeys } from '../config/retired';
import { WEIBO_SESSION_CONFIG } from '../enrich/weibo-session';
import { ensureDefaultConfigsOnce } from '../config/bootstrap';
import { clean, createWorkWithCast, ensureCategory, ensureCharacter } from '../db/entities';
import { localizeProfileImages } from '../storage/remote';
import { indexNowArticleSelect, submitIndexNowArticle, submitIndexNowDeletion } from '../indexnow';
import * as M from '../db/mappers';
import type { AuthContext } from './auth-context';
import { hashPassword, verifyPassword } from '../auth/password';
import { createSession, deleteSession, resolveSession, userIdOfSession } from '../auth/session-store';
import {
  categorySchema,
  commentSchema,
  orderSchema,
  siteConfigSchema,
  userSchema,
  type Article,
  type Comment,
  type Order,
  type PaginationMeta,
  type SiteConfig,
  type User,
  type WorkDetail,
} from '../validation/models';

export interface Paged<T> {
  data: T[];
  meta: PaginationMeta;
}

const emptyMeta: PaginationMeta = { total: 0, page: 1, limit: 24 };

function emptyPaged<T>(limit = 24): Paged<T> {
  return { data: [], meta: { ...emptyMeta, limit } };
}

function paged<T>(data: T[], total: number, page: number, limit: number): Paged<T> {
  return {
    data,
    meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / Math.max(limit, 1))) },
  };
}

function intOf(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 递归把 BigInt / Date / Decimal 转成 JSON 友好值（后台列表直接用） */
export function toJson(value: unknown): any {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJson);
  if (value && typeof value === 'object') {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Prisma Decimal 的 toJSON 是字符串，这里统一成 number
      obj[k] = v && typeof v === 'object' && 'toNumber' in (v as object) ? Number(v) : toJson(v);
    }
    return obj;
  }
  return value;
}

// ---------------------------------------------------------------- 文章

const ARTICLE_INCLUDE = {
  author: true,
  coser: true,
  work: true,
  character: true,
  images: { orderBy: { sort: 'asc' } },
  downloads: true,
} as const;

export interface ArticleQuery {
  page?: number;
  limit?: number;
  coserId?: number;
  workId?: number;
  characterId?: number;
  nsfw?: string;
  status?: string;
  title?: string;
  type?: string;
  sort?: string;
  sortBy?: string;
  sortOrder?: string;
}

function articleQueryKey(prefix: string, query: object): string {
  const parts = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return `${prefix}:${parts}`;
}

/**
 * 列表查询条件。
 *
 * NSFW 可见性（这里曾是 bug 源头）：
 * - `nsfw=1` → 只要 NSFW；`nsfw=0` → 只要非 NSFW（显式筛选优先）；
 * - 未指定 → **已登录用户看全部**（图片由 applyNsfwMedia 按「显示敏感内容」
 *   偏好决定原图 / 烘焙模糊图），匿名访客只看非 NSFW（年龄门槛）。
 *
 * 早前无论是否登录都强制 `isNsfw=false`，导致审核标记过的文章从列表、
 * 搜索结果、Coser 页、作品页里整体消失，只有登录后手动进 /nsfw 才找得到。
 */
function articleWhere(query: ArticleQuery, publicOnly: boolean, allowNsfw = false) {
  const where: Record<string, unknown> = {};

  if (publicOnly) where.status = 'PUBLISHED';
  else if (query.status) where.status = query.status;

  if (query.nsfw === '1' && !allowNsfw) where.id = { in: [] };
  else if (query.nsfw === '1') where.AND = [NSFW_ARTICLE];
  else if (query.nsfw === '0' || !allowNsfw) where.AND = [SFW_ARTICLE];

  const coserId = intOf(query.coserId);
  const workId = intOf(query.workId);
  const characterId = intOf(query.characterId);
  if (coserId) where.coserId = BigInt(coserId);
  if (workId) where.workId = BigInt(workId);
  if (characterId) where.characterId = BigInt(characterId);
  if (query.type) where.type = query.type;
  if (query.title) where.title = { contains: query.title, mode: 'insensitive' };

  return where;
}

function articleOrder(query: ArticleQuery) {
  const dir = String(query.sortOrder ?? 'DESC').toUpperCase() === 'ASC' ? 'asc' : 'desc';
  switch (query.sortBy) {
    case 'views':
      return { views: dir } as const;
    case 'likes':
      return { likes: dir } as const;
    case 'updatedAt':
      return { updatedAt: dir } as const;
    default:
      return { createdAt: dir } as const;
  }
}

/** 登录用户的点赞 / 收藏状态（列表用，一次查询批量取） */
async function personalFlags(
  auth: AuthContext | undefined,
  ids: bigint[],
): Promise<Map<number, { isLiked: boolean; isFavorited: boolean }>> {
  const result = new Map<number, { isLiked: boolean; isFavorited: boolean }>();
  const userId = await userIdOfSession(auth?.token);
  const db = getDb();
  if (!userId || !db || ids.length === 0) return result;

  const [likes, favorites] = await Promise.all([
    db.articleLike.findMany({
      where: { userId: BigInt(userId), articleId: { in: ids } },
      select: { articleId: true },
    }),
    db.favorite.findMany({
      where: { userId: BigInt(userId), articleId: { in: ids } },
      select: { articleId: true },
    }),
  ]);

  const liked = new Set(likes.map((item) => Number(item.articleId)));
  const favored = new Set(favorites.map((item) => Number(item.articleId)));
  for (const id of ids) {
    const key = Number(id);
    result.set(key, { isLiked: liked.has(key), isFavorited: favored.has(key) });
  }
  return result;
}

export async function getArticles(
  query: ArticleQuery = {},
  auth?: AuthContext,
): Promise<Paged<Article>> {
  const db = getDb();
  const limit = Math.min(Math.max(intOf(query.limit) || PAGE_SIZE, 1), 100);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db) return emptyPaged<Article>(limit);

  const anonymous = !auth?.token;
  const loader = async () => {
    const where = articleWhere(query, true, !anonymous);
    const [rows, total] = await Promise.all([
      db.article.findMany({
        where,
        include: ARTICLE_INCLUDE,
        orderBy: articleOrder(query),
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.article.count({ where }),
    ]);

    const flags = await personalFlags(
      auth,
      rows.map((row) => row.id),
    );
    const articles = rows.map((row) => M.mapArticle(row, flags.get(Number(row.id))));
    // 列表页封面同样要走烘焙替换：早前列表封面一直是原图，
    // 没开启「显示敏感内容」也能在列表里看到敏感图的原图封面。
    await applyNsfwMedia(articles, auth);
    return paged(articles, total, page, limit);
  };

  // 仅匿名请求走缓存，登录态千人千面
  if (!anonymous) return loader();
  return cached(articleQueryKey(cacheKey.articleList(''), query), 60, loader);
}

async function allowsOriginalNsfwImages(auth?: AuthContext): Promise<boolean> {
  return Boolean(auth?.token && (await getUserConfig(auth)).nsfwView === true);
}

/** 列表和详情统一替换图片，未生成烘焙图时使用占位图。 */
export async function applyNsfwMedia(
  articles: Pick<Article, 'images' | 'cover' | 'nsfwBlurred' | 'blurredImages'>[],
  auth?: AuthContext,
  allowOriginal?: boolean,
): Promise<void> {
  if (articles.length === 0 || (allowOriginal ?? await allowsOriginalNsfwImages(auth))) return;

  const targets = new Set<string>();
  for (const article of articles) {
    if (article.cover) targets.add(article.cover);
    for (const image of article.images ?? []) targets.add(image);
  }
  const media = await resolveBakedMap([...targets]);

  for (const article of articles) {
    const blurred: string[] = [];
    const displayUrl = (src: string): string => {
      const asset = media.get(src);
      if (!asset || !isNsfwLevel(asset.exposure)) return src;
      return asset.bakedUrl ?? '/logo.png';
    };
    article.images = (article.images ?? []).map((src) => {
      const displayed = displayUrl(src);
      if (displayed !== src) blurred.push(displayed);
      return displayed;
    });
    const originalCover = article.cover;
    if (originalCover) article.cover = displayUrl(originalCover);
    article.nsfwBlurred = blurred.length > 0 || originalCover !== article.cover;
    article.blurredImages = blurred;
  }
}

async function galleryAccess(articleId: bigint, auth?: AuthContext) {
  const userId = await userIdOfSession(auth?.token);
  if (!userId) return 'preview';
  const user = await getDb()?.user.findUnique({
    where: { id: BigInt(userId) },
    select: { isMember: true, membershipEnd: true },
  });
  if (!user) return 'preview';
  if (activeMember(user)) return 'member';
  const entry = await getDb()?.pointsEntry.findUnique({
    where: { event: galleryEvent(BigInt(userId), articleId) },
    select: { id: true },
  });
  return entry ? 'redeemed' : 'preview';
}

export async function getArticle(
  id: string | number,
  auth?: AuthContext,
  adminPreview = false,
): Promise<Article | null> {
  const db = getDb();
  const articleId = intOf(id);
  if (!db || !articleId) return null;

  const loader = async () => {
    const row = await db.article.findUnique({
      where: { id: BigInt(articleId) },
      include: ARTICLE_INCLUDE,
    });
    if (!row) return null;
    // 未发布内容仅允许经过后台守卫的编辑页预览
    if (row.status !== 'PUBLISHED' && !adminPreview) return null;
    // NSFW 内容仅登录用户可见：匿名点进来直接 404，
    // 与列表页（匿名不展示 NSFW）口径一致，不靠前端模糊兜底。
    if (isArticleNsfw(row) && !auth?.token) return null;
    const flags = await personalFlags(auth, [row.id]);
    const access = adminPreview ? 'admin' : row.requireMembership ? await galleryAccess(row.id, auth) : 'preview';
    // Only the detail view may expose previews. Respect additional access restrictions.
    const previewCount = access === 'preview' && redeemable(row) && (!row.requireLogin || auth?.token)
      ? previewLimit((await getPublicConfig()).membership_preview_images)
      : 0;
    const article = M.mapArticle(row, flags.get(articleId), access, previewCount) as Article;
    if (adminPreview) article.isNsfw = row.isNsfw;
    // 按用户「显示敏感内容」偏好决定详情页原图 / 烘焙模糊图
    const originalImages = article.images;
    await applyNsfwMedia([article], auth);
    if (auth?.token && !adminPreview && article.blurredImages?.length) {
      const ids = new Map(row.images.map(image => [image.url, String(image.id)]));
      article.blurredImageIds = originalImages.map((url, index) =>
        article.images[index] !== url ? ids.get(url) ?? null : null,
      );
    }
    return article;
  };

  if (auth?.token) return loader();
  return cached(cacheKey.article(articleId), 60, loader);
}

/**
 * 只取网盘下载资源（含地址 / 提取码）。
 *
 * 单独开一个函数的原因：下载地址属于「验证通过后才该知道」的数据，
 * 不能随 getArticle() 一起进首屏 HTML，否则 View Source 就能拿到链接，
 * 前端那道人机验证门禁等于摆设。
 */
export async function getArticleDownloads(
  id: string | number,
  auth?: AuthContext,
): Promise<Array<{ id?: number; type: string; url: string; password: string; extractionCode: string }>> {
  const db = getDb();
  const articleId = intOf(id);
  if (!db || !articleId) return [];

  const access = await galleryAccess(BigInt(articleId), auth);
  const rows = await db.download.findMany({
    where: {
      articleId: BigInt(articleId),
      article: {
        status: 'PUBLISHED',
        ...(auth?.token ? {} : { ...SFW_ARTICLE, requireLogin: false }),
        ...(access === 'member' ? {} : access === 'redeemed'
          ? { OR: [{ requireMembership: false }, { requirePayment: false, requireFollow: false }] }
          : { requireMembership: false }),
      },
    },
    orderBy: { id: 'asc' },
  });

  return rows.map((row) => ({
    id: Number(row.id),
    type: String(row.type ?? 'other'),
    url: String(row.url ?? ''),
    password: String(row.password ?? ''),
    extractionCode: String(row.extractionCode ?? ''),
  }));
}

export async function getArticleRecommendations(
  id: string | number,
  auth?: AuthContext,
): Promise<Article[]> {
  const db = getDb();
  const articleId = intOf(id);
  if (!db || !articleId) return [];

  // 登录用户可见 NSFW，匿名不可见 —— 结果不同，缓存键必须分开，
  // 否则匿名请求会把「只有登录用户该看到的列表」写进缓存给所有人。
  const allowNsfw = Boolean(auth?.token);
  const loader = async () => {
    const source = await db.article.findUnique({
      where: { id: BigInt(articleId) },
      select: { coserId: true, workId: true },
    });
    if (!source) return [];

    const rows = await db.article.findMany({
      where: {
        status: 'PUBLISHED',
        ...(allowNsfw ? {} : { AND: [SFW_ARTICLE] }),
        id: { not: BigInt(articleId) },
        OR: [
          source.coserId ? { coserId: source.coserId } : undefined,
          source.workId ? { workId: source.workId } : undefined,
        ].filter(Boolean) as object[],
      },
      include: ARTICLE_INCLUDE,
      orderBy: { views: 'desc' },
      take: 8,
    });

    const flags = await personalFlags(
      auth,
      rows.map((row) => row.id),
    );
    const articles = rows.map((row) => M.mapArticle(row, flags.get(Number(row.id))));
    await applyNsfwMedia(articles, auth);
    return articles;
  };
  if (auth?.token) return loader();
  return cached(cacheKey.articleRelated(`recommend-${articleId}-sfw-protected`), 120, loader);
}

export async function getArticleRelated(
  id: string | number,
  auth?: AuthContext,
): Promise<{ sameCoser: Article[]; sameCharacter: Article[]; sameWork: Article[] }> {
  const db = getDb();
  const articleId = intOf(id);
  const empty = { sameCoser: [], sameCharacter: [], sameWork: [] };
  if (!db || !articleId) return empty;

  const source = await db.article.findUnique({
    where: { id: BigInt(articleId) },
    select: { coserId: true, characterId: true, workId: true },
  });
  if (!source) return empty;

  const visibility = auth?.token ? {} : { ...SFW_ARTICLE, listRequireLogin: false };
  const related = (field: keyof typeof source) => {
    const value = source[field];
    if (!value) return Promise.resolve([]);
    return db.article.findMany({
      where: { id: { not: BigInt(articleId) }, status: 'PUBLISHED', ...visibility, [field]: value },
      include: ARTICLE_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 12,
    });
  };

  const groups = await Promise.all([related('coserId'), related('characterId'), related('workId')]);
  const rows = groups.flat();
  const flags = await personalFlags(auth, rows.map(row => row.id));
  const [sameCoser, sameCharacter, sameWork] = groups.map(group =>
    group.map(row => M.mapArticle(row, flags.get(Number(row.id)))),
  );
  await applyNsfwMedia([...sameCoser, ...sameCharacter, ...sameWork], auth);
  return { sameCoser, sameCharacter, sameWork };
}

export async function searchArticles(
  keyword: string,
  query: Omit<ArticleQuery, 'title'> = {},
  auth?: AuthContext,
): Promise<Paged<Article>> {
  const db = getDb();
  const limit = Math.min(Math.max(intOf(query.limit) || PAGE_SIZE, 1), 100);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db || !keyword.trim()) return emptyPaged<Article>(limit);

  // 搜索同样遵守「登录用户可见 NSFW」：否则被审核标记过的条目搜不到，
  // 用户会以为文章丢了。匿名仍只搜非 NSFW。
  const where = {
    AND: [articleWhere(query, true, Boolean(auth?.token)), articleSearch(keyword)],
  };

  const [rows, total] = await Promise.all([
    db.article.findMany({
      where,
      include: ARTICLE_INCLUDE,
      orderBy: articleOrder({ ...query, sortBy: query.sortBy ?? (query.sort === 'popular' ? 'views' : query.sort) }),
      skip: (page - 1) * limit,
      take: limit,
    }),
    db.article.count({ where }),
  ]);

  const flags = await personalFlags(
    auth,
    rows.map((row) => row.id),
  );
  const articles = rows.map((row) => M.mapArticle(row, flags.get(Number(row.id))));
  // 封面同样要按「显示敏感内容」偏好决定原图 / 烘焙图
  await applyNsfwMedia(articles, auth);
  return paged(articles, total, page, limit);
}

// ---------------------------------------------------------------- 首页聚合

export interface HomeWork {
  id: number;
  name: string;
  cover: string | null;
  avatar: string | null;
  articleCount: number;
}

export interface HomeFeed {
  /** 焦点图：全站浏览量最高的一篇 */
  spotlight: Article | null;
  /** 人气榜：紧随焦点图之后的 10 篇（浏览量降序） */
  ranked: Article[];
  /** 最新上架 */
  latest: Article[];
  cosers: Array<z.infer<typeof categorySchema>>;
  works: HomeWork[];
  stats: { articles: number; images: number; views: number; cosers: number; works: number };
}

const EMPTY_HOME_FEED: HomeFeed = {
  spotlight: null,
  ranked: [],
  latest: [],
  cosers: [],
  works: [],
  stats: { articles: 0, images: 0, views: 0, cosers: 0, works: 0 },
};

/**
 * 首页用的聚合数据：一次取齐，避免首页为每个区块各查一次库。
 *
 * NSFW 可见性与列表页同口径：
 * - 登录用户（`auth.token` 有效）→ 包含已发布的 NSFW 条目，封面按其
 *   「显示敏感内容」偏好决定原图 / 烘焙模糊图；
 * - 匿名访客 → 只看非 NSFW（年龄门槛）。
 * 两种结果不同，缓存键必须分开，否则匿名请求会把受限结果写进缓存。
 */
export async function getHomeFeed(auth?: AuthContext): Promise<HomeFeed> {
  const db = getDb();
  if (!db) return EMPTY_HOME_FEED;

  const allowNsfw = Boolean(auth?.token);
  const allowOriginal = await allowsOriginalNsfwImages(auth);
  const audience = allowNsfw ? (allowOriginal ? 'original' : 'protected') : 'anonymous';
  return cached(`article:home-feed:${audience}`, 60, async () => {
    const where = { status: 'PUBLISHED', ...(allowNsfw ? {} : SFW_ARTICLE) };

    const [hotRows, latestRows, coserRows, workRows, articleCount, sums, coserCount, workCount] =
      await Promise.all([
        db.article.findMany({
          where,
          include: ARTICLE_INCLUDE,
          orderBy: [{ views: 'desc' }, { id: 'desc' }],
          take: 11,
        }),
        db.article.findMany({
          where,
          include: ARTICLE_INCLUDE,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 12,
        }),
        db.category.findMany({
          where: { status: 'ENABLED' },
          include: { _count: { select: { articles: true } } },
          orderBy: { articles: { _count: 'desc' } },
          take: 12,
        }),
        db.work.findMany({
          where: { status: 'ENABLED' },
          include: { _count: { select: { articles: true } } },
          orderBy: { articles: { _count: 'desc' } },
          take: 8,
        }),
        db.article.count({ where }),
        db.article.aggregate({ where, _sum: { imageCount: true, views: true } }),
        db.category.count({ where: { status: 'ENABLED' } }),
        db.work.count({ where: { status: 'ENABLED' } }),
      ]);

    const spotlight = hotRows[0] ? M.mapArticle(hotRows[0]) : null;
    const ranked = hotRows.slice(1, 11).map((row) => M.mapArticle(row));
    const latest = latestRows.map((row) => M.mapArticle(row));
    // 首页封面同样按「显示敏感内容」偏好做原图 / 烘焙图替换
    await applyNsfwMedia([...(spotlight ? [spotlight] : []), ...ranked, ...latest], auth, allowOriginal);

    return {
      spotlight,
      ranked,
      latest,
      cosers: coserRows.map((row) => M.mapCategory(row)),
      works: workRows.map((row) => ({
        id: Number(row.id),
        name: row.name,
        cover: row.cover,
        avatar: row.avatar,
        articleCount: Number(row._count.articles),
      })),
      stats: {
        articles: articleCount,
        images: Number(sums._sum.imageCount ?? 0),
        views: Number(sums._sum.views ?? 0),
        cosers: coserCount,
        works: workCount,
      },
    };
  });
}

// ---------------------------------------------------------------- Coser（分类）

export interface CoserQuery {
  page?: number;
  limit?: number;
  name?: string;
  sortBy?: string;
  sortOrder?: string;
}

export async function getCosers(query: CoserQuery = {}): Promise<Paged<z.infer<typeof categorySchema>>> {
  const db = getDb();
  const limit = Math.min(Math.max(intOf(query.limit) || PAGE_SIZE, 1), 200);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db) return emptyPaged(limit);

  return cached(articleQueryKey('cosers:list', query as Record<string, unknown>), 60, async () => {
    const where: Record<string, unknown> = { status: 'ENABLED' };
    if (query.name) where.name = { contains: query.name, mode: 'insensitive' };

    const orderBy =
      query.sortBy === 'articleCount'
        ? { articles: { _count: String(query.sortOrder).toUpperCase() === 'ASC' ? 'asc' : 'desc' } }
        : { sort: 'asc' as const };

    const [rows, total] = await Promise.all([
      db.category.findMany({
        where,
        include: { _count: { select: { articles: true } } },
        orderBy: orderBy as never,
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.category.count({ where }),
    ]);

    return paged(rows.map(M.mapCategory), total, page, limit);
  });
}

export async function getCoser(id: string | number): Promise<z.infer<typeof categorySchema> | null> {
  const db = getDb();
  const coserId = intOf(id);
  if (!db || !coserId) return null;

  return cached(cacheKey.coser(coserId), 60, async () => {
    const row = await db.category.findUnique({
      where: { id: BigInt(coserId) },
      include: { _count: { select: { articles: true } } },
    });
    return row ? M.mapCategory(row) : null;
  });
}

// ---------------------------------------------------------------- 作品 / 角色

export async function getWorkDetail(id: string | number): Promise<WorkDetail | null> {
  const db = getDb();
  const workId = intOf(id);
  if (!db || !workId) return null;

  return cached(cacheKey.work(workId), 60, async () => {
    const work = await db.work.findUnique({
      where: { id: BigInt(workId) },
      include: {
        characters: {
          include: { _count: { select: { articles: true } } },
          orderBy: { sort: 'asc' },
        },
      },
    });
    if (!work) return null;

    // 归属该作品的 Coser（按作品下的文章聚合）
    const articleCategories = await db.article.findMany({
      where: { workId: BigInt(workId), status: 'PUBLISHED', coserId: { not: null } },
      select: { coser: { select: { id: true, name: true } } },
    });

    const coserMap = new Map<number, { id: number; name: string; articleCount: number }>();
    for (const item of articleCategories) {
      if (!item.coser) continue;
      const key = Number(item.coser.id);
      const existing = coserMap.get(key);
      if (existing) existing.articleCount += 1;
      else coserMap.set(key, { id: key, name: item.coser.name, articleCount: 1 });
    }

    return {
      work: {
        id: Number(work.id),
        name: work.name,
        description: work.description,
        cover: work.cover,
        avatar: work.avatar,
        articleCount: work.characters.reduce((sum, item) => sum + Number(item._count.articles), 0),
      },
      characters: work.characters.map((item) => ({
        id: Number(item.id),
        name: item.name,
        aliases: item.aliases,
        avatar: item.avatar,
        background: item.background,
        articleCount: Number(item._count.articles),
      })),
      cosers: [...coserMap.values()].sort((a, b) => b.articleCount - a.articleCount),
    };
  });
}

export async function getWorks(query: { page?: number; limit?: number; name?: string } = {}) {
  const db = getDb();
  const limit = Math.min(Math.max(intOf(query.limit) || 20, 1), 200);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db) return emptyPaged<never>(limit);

  return cached(articleQueryKey('works:list', query as Record<string, unknown>), 60, async () => {
    const where: Record<string, unknown> = {};
    if (query.name) Object.assign(where, workSearch(query.name), { status: 'ENABLED' });

    const [rows, total] = await Promise.all([
      db.work.findMany({
        where,
        include: {
          _count: { select: { articles: true, characters: true } },
          characters: {
            select: { id: true, name: true, avatar: true },
            take: 6,
            orderBy: { sort: 'asc' },
          },
        },
        orderBy: { sort: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.work.count({ where }),
    ]);

    return paged(
      rows.map((row) => ({
        id: Number(row.id),
        name: row.name,
        description: row.description,
        cover: row.cover,
        avatar: row.avatar,
        status: row.status,
        articleCount: Number(row._count.articles),
        characters: row.characters.map((item) => ({
          id: Number(item.id),
          name: item.name,
          avatar: item.avatar,
        })),
      })),
      total,
      page,
      limit,
    );
  });
}

export interface CharacterSuggestion {
  id: number;
  name: string;
  workId: number | null;
  workName: string | null;
  articleCount: number;
}

/** 角色建议和图集搜索使用相同的发布状态与可见性过滤。 */
export async function getCharacters(
  query: { q?: string; limit?: number } = {},
  auth?: AuthContext,
): Promise<Paged<CharacterSuggestion>> {
  const db = getDb();
  const limit = Math.min(Math.max(intOf(query.limit) || 12, 1), 50);
  const keyword = (query.q ?? '').trim();
  if (!db) return emptyPaged<CharacterSuggestion>(limit);

  const allowNsfw = Boolean(auth?.token);
  const visible = articleWhere({}, true, allowNsfw);
  return cached(articleQueryKey('character:list', { q: keyword, limit, allowNsfw }), 60, async () => {
    const rows = await db.character.findMany({
      where: {
        ...(keyword ? characterSearch(keyword) : {}),
        articles: { some: visible },
      },
      include: {
        work: { select: { id: true, name: true } },
        _count: {
          select: { articles: { where: visible } },
        },
      },
      orderBy: { sort: 'asc' },
      take: 200,
    });

    const matched = rows
      .map((row) => ({
        id: Number(row.id),
        name: row.name,
        workId: row.work ? Number(row.work.id) : null,
        workName: row.work?.name ?? null,
        articleCount: Number(row._count.articles),
      }))
      .filter((item) => item.articleCount > 0)
      .sort((a, b) => b.articleCount - a.articleCount || a.name.localeCompare(b.name));

    return paged(matched.slice(0, limit), matched.length, 1, limit);
  });
}

// ---------------------------------------------------------------- 评论

export async function getComments(
  articleId: string | number,
  query: { page?: number; limit?: number } = {},
  auth?: AuthContext,
): Promise<Comment[]> {
  const db = getDb();
  const id = intOf(articleId);
  if (!db || !id) return [];

  const limit = Math.min(Math.max(intOf(query.limit) || 50, 1), 200);
  const page = Math.max(intOf(query.page) || 1, 1);

  const rows = await db.comment.findMany({
    where: { articleId: BigInt(id), parentId: null, status: 'VISIBLE' },
    include: { user: true },
    orderBy: { createdAt: 'desc' },
    skip: (page - 1) * limit,
    take: limit,
  });

  // 回复按 rootId 聚合，而不是只取 parentId 的直接子级：
  // 「回复某条二级回复」时，新评论的 parentId 指向那条二级回复，
  // 用 replies 关系（只查直接子级）会把它漏掉，看起来像回复丢失。
  // 这里一把查出所有属于这些顶层评论的回复，再按 rootId 分组。
  const rootIds = rows.map((row) => row.id);
  const flatReplies = rootIds.length
    ? await db.comment.findMany({
        where: {
          articleId: BigInt(id),
          status: 'VISIBLE',
          OR: [{ rootId: { in: rootIds } }, { parentId: { in: rootIds } }],
        },
        include: { user: true, parent: { include: { user: true } } },
        orderBy: { createdAt: 'asc' },
      })
    : [];

  const repliesByRoot = new Map<number, typeof flatReplies>();
  for (const reply of flatReplies) {
    // 二级回复的 rootId 指向顶层；一级回复（无 rootId）由 parentId 归属
    const rootKey = Number(reply.rootId ?? reply.parentId ?? 0);
    if (!rootKey) continue;
    const bucket = repliesByRoot.get(rootKey);
    if (bucket) bucket.push(reply);
    else repliesByRoot.set(rootKey, [reply]);
  }

  void auth;
  return rows
    .map((row) => M.mapComment({ ...row, replies: repliesByRoot.get(Number(row.id)) ?? [] }))
    .map((item) => commentSchema.parse(item));
}

export async function getCommentCount(articleId: string | number): Promise<number> {
  const db = getDb();
  const id = intOf(articleId);
  if (!db || !id) return 0;

  return cached(`comment:count:${id}`, 30, () =>
    db.comment.count({ where: { articleId: BigInt(id), status: 'VISIBLE' } }),
  );
}

export async function createComment(
  input: { articleId: number; content: string; parentId?: number },
  auth: AuthContext,
) {
  const db = getDb();
  const uid = await userIdOfSession(auth.token);
  if (!db || !uid || !input.articleId) return false;
  const articleId = BigInt(input.articleId);
  const cfg = await getPublicConfig();
  const status = cfg.content_comment_audit || cfg.audit_comment_enabled ? 'PENDING' : 'VISIBLE';
  const ok = await db.$transaction(async (tx) => {
    const article = await tx.article.findUnique({ where: { id: articleId, status: 'PUBLISHED' } });
    if (!article) return false;
    const parent = input.parentId
      ? await tx.comment.findUnique({
          where: { id: BigInt(input.parentId), articleId, status: 'VISIBLE' },
        })
      : null;
    if (input.parentId && !parent) return false;
    const row = await tx.comment.create({
      data: {
        articleId,
        userId: BigInt(uid),
        content: input.content,
        parentId: parent?.id,
        rootId: parent?.rootId ?? parent?.id,
        status,
      },
    });
    if (status === 'VISIBLE') {
      await tx.article.update({ where: { id: articleId }, data: { commentCount: { increment: 1 } } });
      await notifyComment(tx, row);
    }
    return true;
  });
  await cacheDel('comment:count:' + articleId, cacheKey.article(input.articleId));
  await cacheInvalidate('article:list');
  return ok ? status : false;
}

// ---------------------------------------------------------------- 账号

export interface TokenPayload {
  token: string;
  refreshToken?: string;
}

export async function login(
  input: { account: string; password: string },
  auth?: AuthContext,
): Promise<{ ok: boolean; tokens?: TokenPayload; message?: string }> {
  const db = getDb();
  if (!db) return { ok: false, message: '数据库未就绪' };

  const account = input.account.trim();
  const user = await db.user.findFirst({
    where: {
      OR: [
        { username: account },
        { email: { equals: account, mode: 'insensitive' } },
        { phone: account },
      ],
    },
  });
  if (!user) return { ok: false };

  if (user.status === 'BANNED') return { ok: false, message: '账号已被封禁' };

  const valid = await verifyPassword(input.password, user.passwordHash);
  if (!valid) return { ok: false };

  const session = await createSession(user.id, { deviceId: auth?.deviceId });
  if (!session) return { ok: false, message: '会话创建失败' };

  return { ok: true, tokens: { token: session.sid, refreshToken: session.sid } };
}

export async function register(
  body: Record<string, unknown>,
  auth?: AuthContext,
): Promise<{ ok: boolean; tokens?: TokenPayload; message?: string }> {
  const db = getDb();
  if (!db) return { ok: false, message: '数据库未就绪' };

  const username = String(body.username ?? '').trim();
  const email = String(body.email ?? '')
    .trim()
    .toLowerCase();
  const password = String(body.password ?? '');
  const cfg = await getPublicConfig(true);
  if (cfg.user_registration_enabled === false) return { ok: false, message: '注册已关闭' };
  if (!username || !email || !password) return { ok: false, message: '请填写完整注册信息' };
  const code = cfg.invite_code_enabled ? String(body.inviteCode ?? '').trim() : '';
  if (!code && cfg.invite_code_enabled && cfg.invite_code_required)
    return { ok: false, message: '请输入邀请码' };
  if (
    cfg.user_email_verification &&
    !(await consumeCode(email, 'register', String(body.verificationCode ?? '')))
  )
    return { ok: false, message: '邮箱验证码不正确或已过期' };
  const passwordHash = await hashPassword(password);
  const user = await db
    .$transaction(async (tx) => {
      const duplicate = await tx.user.findFirst({
        where: { OR: [{ username }, { email: { equals: email, mode: 'insensitive' } }] },
      });
      if (duplicate) return null;
      const invite = code ? await tx.invite.findUnique({ where: { code } }) : null;
      if (
        code &&
        (!invite ||
          invite.usedAt ||
          invite.usedById ||
          invite.createdAt < inviteCutoff(cfg.invite_code_expire_days))
      )
        return null;
      if (invite) {
        const claim = await tx.invite.updateMany({
          where: { id: invite.id, usedById: null, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (!claim.count) return null;
      }
      const role = await tx.role.upsert({
        where: { name: 'user' },
        update: {},
        create: { name: 'user', label: '普通用户' },
      });
      const created = await tx.user.create({
        data: {
          username,
          nickname: username,
          email,
          passwordHash,
          avatar: String(cfg.user_default_avatar || '') || null,
          invitedById: invite?.inviterId,
          roles: { create: { roleId: role.id } },
        },
      });
      if (invite) {
        await tx.invite.update({ where: { id: invite.id }, data: { usedById: created.id } });
        await notify(tx, invite.inviterId, 'SYSTEM', '邀请成功', '你的邀请码已被使用。');
      }
      await notify(tx, created.id, 'SYSTEM', '欢迎加入', '账号已创建，可在设置中调整通知偏好。');
      return created;
    })
    .catch((error) => {
      if (error.code === 'P2002' || error.code === 'P2003') return null;
      throw error;
    });
  if (!user) return { ok: false, message: '用户名或邮箱已注册，或邀请码无效' };
  const session = await createSession(user.id, { deviceId: auth?.deviceId });
  if (!session) return { ok: false, message: '会话创建失败' };

  return { ok: true, tokens: { token: session.sid, refreshToken: session.sid } };
}

export async function refreshAccessToken(
  refreshToken: string,
  auth?: AuthContext,
): Promise<{ ok: boolean; tokens?: TokenPayload }> {
  void auth;
  const session = await resolveSession(refreshToken);
  if (!session) return { ok: false };
  return { ok: true, tokens: { token: session.id, refreshToken: session.id } };
}

export async function logoutRemote(auth: AuthContext): Promise<void> {
  if (auth.token) await deleteSession(auth.token);
}

export async function getProfile(auth: AuthContext): Promise<User | null> {
  const db = getDb();
  if (!db) return null;

  const session = await resolveSession(auth.token ?? '');
  if (!session) return null;

  const user = await db.user.findUnique({
    where: { id: session.userId },
    include: {
      roles: { include: { role: true } },
      _count: { select: { articles: true } },
    },
  });
  if (!user) return null;

  if (!user.avatar) user.avatar = String((await getPublicConfig()).user_default_avatar || '') || null;
  const mapped = M.mapUser(user);
  const parsed = userSchema.safeParse(mapped);
  return parsed.success ? parsed.data : (mapped as unknown as User);
}

export async function updateProfile(
  _id: string | number,
  body: { nickname?: string; bio?: string; description?: string; avatar?: string },
  auth: AuthContext,
) {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId) return false;

  const data: Record<string, unknown> = {};
  if (body.nickname !== undefined) data.nickname = body.nickname;
  if (body.bio !== undefined) data.description = body.bio;
  if (body.description !== undefined) data.description = body.description;
  if (body.avatar !== undefined) data.avatar = body.avatar;

  if (Object.keys(data).length === 0) return true;

  await db.user.update({ where: { id: BigInt(userId) }, data });
  await cacheDel(cacheKey.user(userId));
  return true;
}

export async function changePassword(
  body: { oldPassword: string; newPassword: string },
  auth: AuthContext,
) {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId) return { ok: false, message: '未登录' };

  const user = await db.user.findUnique({ where: { id: BigInt(userId) } });
  if (!user) return { ok: false, message: '用户不存在' };

  const valid = await verifyPassword(body.oldPassword, user.passwordHash);
  if (!valid) return { ok: false, message: '原密码不正确' };

  await db.user.update({
    where: { id: user.id },
    data: { passwordHash: await hashPassword(body.newPassword) },
  });
  return { ok: true, message: '密码已更新' };
}

// ---------------------------------------------------------------- 站点配置

const BOOL_CONFIG_KEYS = new Set([
  'seo_indexnow_enabled',
  'content_list_require_login',
  'system_maintenance',
  'content_default_nsfw',
  'content_comment_audit',
  'audit_comment_enabled',
  'audit_article_enabled',
  'favorite_enabled',
  'user_registration_enabled',
  'user_email_verification',
  'invite_code_enabled',
  'invite_code_required',
  'payment_alipay_enabled',
  'payment_wechat_enabled',
  'payment_epay_enabled',
  'payment_epay_alipay_enabled',
  'payment_epay_wxpay_enabled',
  'payment_epay_usdt_enabled',
]);

const NUM_CONFIG_KEYS = new Set([
  'membership_preview_images',
  'membership_day_points',
  'membership_gallery_points',
  'membership_price_1m',
  'membership_price_3m',
  'membership_price_6m',
  'membership_price_12m',
  'membership_price_lifetime',
]);

/**
 * 绝不允许进入 getPublicConfig 的键。
 *
 * siteConfigSchema 是 .loose()，未知键不会被过滤；如果直接解析全部 configs，
 * ingest_token / Turnstile secret / 支付私钥 / S3 访问密钥都会随公开配置
 * 进入页面上下文。这里按前缀/键名剔除，其余公开键保持原行为。
 */
function isSensitiveConfigKey(key: string): boolean {
  if (key === WEIBO_SESSION_CONFIG) return true;
  if (key === 'seo_indexnow_key') return true;
  if (key.startsWith('user_config:')) return true;
  if (key === 'ingest_token' || key === 'open_api_token' || key === 'turnstile_secret_key') return true;
  if (key.startsWith('storage_')) return true;
  if (key.startsWith('payment_') && !key.endsWith('_enabled')) return true;
  return false;
}

function configRowsToObject(rows: Array<{ key: string; value: string | null }>) {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    const raw = row.value ?? '';
    if (BOOL_CONFIG_KEYS.has(row.key)) out[row.key] = raw === 'true' || raw === '1';
    else if (NUM_CONFIG_KEYS.has(row.key)) out[row.key] = Number(raw) || 0;
    else out[row.key] = raw;
  }
  return out;
}

export async function getPublicConfig(force = false): Promise<SiteConfig> {
  const db = getDb();
  if (!db) return {} as SiteConfig;

  const loader = async () => {
    // 读配置前先确保默认项存在：生产空库首次访问时自动补齐，
    // 否则 site_name / Logo / SEO / 注册开关等全是空值。
    await ensureDefaultConfigsOnce();
    const rows = await db.config.findMany({
      where: { NOT: { key: { startsWith: 'user_config:' } } },
      select: { key: true, value: true },
    });
    const publicRows = rows.filter((row) => !isSensitiveConfigKey(row.key) && !retiredConfidenceKeys.has(row.key));
    const parsed = siteConfigSchema.safeParse(configRowsToObject(publicRows));
    if (parsed.success) return parsed.data;
    // One malformed optional setting must not switch off registration and review policies.
    const valid = configRowsToObject(publicRows);
    for (const issue of parsed.error.issues) delete valid[String(issue.path[0])];
    return siteConfigSchema.parse(valid);
  };

  if (force) {
    await cacheDel(cacheKey.siteConfig());
    return loader();
  }
  return cached(cacheKey.siteConfig(), 120, loader);
}

export async function getAdvertisementConfig(): Promise<Record<string, unknown>> {
  const db = getDb();
  if (!db) return {};

  await ensureDefaultConfigsOnce();

  return cached('config:advertisement', 120, async () => {
    const rows = await db.config.findMany({
      where: { key: { startsWith: 'ad_' } },
      select: { key: true, value: true },
    });
    return configRowsToObject(rows);
  });
}

export interface ConfigItem {
  id: number;
  key: string;
  value: string;
  description?: string;
  group?: string;
}

/** 按分组读取站点配置（后台系统设置） */
export async function getConfigGroup(group: string, auth?: AuthContext): Promise<ConfigItem[]> {
  void auth;
  const db = getDb();
  if (!db) return [];

  // 后台系统设置页同样要看到完整默认项（生产空库下不至于是一片空白表单）
  await ensureDefaultConfigsOnce();

  const rows = await db.config.findMany({
    where: { group, NOT: { key: { startsWith: 'user_config:' } } },
    orderBy: { id: 'asc' },
  });

  const legacyAudit =
    group === 'audit' ? await db.config.findUnique({ where: { key: 'content_comment_audit' } }) : null;
  return rows
    .filter((row) => !row.key.startsWith('turnstile_') && row.key !== WEIBO_SESSION_CONFIG && row.key !== 'content_comment_audit' && !retiredConfidenceKeys.has(row.key))
    .map((row) => ({
      id: Number(row.id),
      key: row.key,
      value:
        row.key === 'audit_comment_enabled' && ['true', '1'].includes(legacyAudit?.value ?? '')
          ? 'true'
          : (row.value ?? ''),
      description:
        row.key === 'commission_rate' ? '分销比例（0 到 1，0.1 表示 10%）' : (row.remark ?? undefined),
      group: row.group,
    }));
}

/** 后台批量保存配置 */
export async function saveConfigGroup(
  items: Array<{ id?: number; key: string; value?: string; description?: string }>,
): Promise<boolean> {
  const db = getDb();
  if (!db || items.length === 0 || items.some(item => item.key === WEIBO_SESSION_CONFIG)) return false;
  const audit =
    items.find((i) => i.key === 'audit_comment_enabled') ??
    items.find((i) => i.key === 'content_comment_audit');
  if (audit)
    items = [
      ...items.filter((i) => !['audit_comment_enabled', 'content_comment_audit'].includes(i.key)),
      { key: 'audit_comment_enabled', value: audit.value },
      { key: 'content_comment_audit', value: audit.value },
    ];

  try {
    await db.$transaction(
      items.map((item) =>
        db.config.upsert({
          where: { key: item.key },
          create: {
            key: item.key,
            value: item.value ?? '',
            remark: item.description ?? null,
          },
          update: {
            value: item.value ?? '',
            ...(item.description !== undefined ? { remark: item.description } : {}),
          },
        }),
      ),
    );
    await cacheDel(cacheKey.siteConfig(), 'config:advertisement');
    if (items.some(item => item.key === 'membership_preview_images')) {
      await cacheInvalidate('article:detail:');
    }
    return true;
  } catch (error) {
    console.warn('[config] 保存失败', error);
    return false;
  }
}

function userConfigKey(userId: number): string {
  return `user_config:${userId}`;
}

export async function getUserConfig(auth: AuthContext, fresh = false) {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId) return {};

  const key = userConfigKey(userId);
  const hit = fresh ? null : await privateGet<Record<string, unknown>>(key);
  if (hit) return hit;
  const row = await db.config.findUnique({ where: { key } });
  if (!row?.value) return {};
  try {
    const value = JSON.parse(row.value) as Record<string, unknown>;
    await privateSet(key, value);
    return value;
  } catch {
    return {};
  }
}

export async function updateUserConfig(body: Record<string, unknown>, auth: AuthContext) {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId) return false;

  const current = await getUserConfig(auth, true);
  const next = { ...current, ...body };

  await db.config.upsert({
    where: { key: userConfigKey(userId) },
    create: { key: userConfigKey(userId), value: JSON.stringify(next), group: 'user' },
    update: { value: JSON.stringify(next) },
  });
  await cacheDel(userConfigKey(userId));
  return true;
}

// ---------------------------------------------------------------- 个人中心列表

export async function getBrowseHistory(
  query: { page?: number; limit?: number },
  auth: AuthContext,
): Promise<Paged<Article>> {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  const limit = Math.min(Math.max(intOf(query.limit) || PAGE_SIZE, 1), 100);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db || !userId) return emptyPaged<Article>(limit);

  const where = { userId: BigInt(userId), article: { status: 'PUBLISHED' } };
  const [rows, total] = await Promise.all([
    db.browseHistory.findMany({
      where,
      include: { article: { include: ARTICLE_INCLUDE } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    db.browseHistory.count({ where }),
  ]);

  const articles = rows.filter((row) => row.article).map((row) => ({...M.mapArticle(row.article),progress:row.progress}));
  await applyNsfwMedia(articles, auth);
  return paged(articles, total, page, limit);
}

/**
 * 点赞 / 收藏开关。
 *
 * 两张表都是 (userId, articleId) 复合主键，没有自增 id，
 * 因此用 upsert / deleteMany 而不是 create / delete。
 * 计数走 increment / decrement，避免「先读后写」在并发下丢更新；
 * 计数下限用 updateMany + where 兜住，不让它变成负数。
 */
async function toggleJoin(
  table: 'like' | 'favorite',
  articleId: number,
  auth: AuthContext,
): Promise<{ ok: boolean; active: boolean; count: number }> {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId || !articleId) return { ok: false, active: false, count: 0 };

  const key = { userId: BigInt(userId), articleId: BigInt(articleId) };
  const article = await db.article.findUnique({
    where: { id: BigInt(articleId) },
    select: { id: true, authorId: true, title: true, status: true },
  });
  if (article?.status !== 'PUBLISHED') return { ok: false, active: false, count: 0 };

  if (table === 'like') {
    const existing = await db.articleLike.findUnique({ where: { userId_articleId: key } });
    if (existing) {
      await db.$transaction([
        db.articleLike.delete({ where: { userId_articleId: key } }),
        db.article.update({
          where: { id: BigInt(articleId) },
          data: { likes: { decrement: 1 } },
        }),
      ]);
      // 兜住负数（历史上可能有种子数据没同步计数）
      await db.article.updateMany({
        where: { id: BigInt(articleId), likes: { lt: 0 } },
        data: { likes: 0 },
      });
    } else {
      await db.$transaction(async (tx) => {
        await tx.articleLike.create({ data: key });
        await tx.article.update({ where: { id: key.articleId }, data: { likes: { increment: 1 } } });
        if (article.authorId !== key.userId)
          await notify(tx, article.authorId, 'LIKE', '图集收到点赞', article.title);
      });
    }
    const row = await db.article.findUnique({
      where: { id: BigInt(articleId) },
      select: { likes: true },
    });
    await cacheDel(cacheKey.article(articleId));
    await cacheInvalidate('article:list');
    return { ok: true, active: !existing, count: Number(row?.likes ?? 0) };
  }

  if ((await getPublicConfig()).favorite_enabled === false)
    return { ok: false, active: false, count: 0 };
  const existing = await db.favorite.findUnique({ where: { userId_articleId: key } });
  if (existing) {
    await db.$transaction([
      db.favorite.delete({ where: { userId_articleId: key } }),
      db.article.update({
        where: { id: BigInt(articleId) },
        data: { favoriteCount: { decrement: 1 } },
      }),
    ]);
    await db.article.updateMany({
      where: { id: BigInt(articleId), favoriteCount: { lt: 0 } },
      data: { favoriteCount: 0 },
    });
  } else {
    await db.$transaction([
      db.favorite.create({ data: key }),
      db.article.update({
        where: { id: BigInt(articleId) },
        data: { favoriteCount: { increment: 1 } },
      }),
    ]);
  }
  const row = await db.article.findUnique({
    where: { id: BigInt(articleId) },
    select: { favoriteCount: true },
  });
  await cacheDel(cacheKey.article(articleId));
  await cacheInvalidate('article:list');
  return { ok: true, active: !existing, count: Number(row?.favoriteCount ?? 0) };
}

/** 点赞开关（已赞则取消） */
export async function toggleLike(
  articleId: number,
  auth: AuthContext,
): Promise<{ ok: boolean; active: boolean; count: number }> {
  return toggleJoin('like', articleId, auth);
}

/** 收藏开关（已收藏则取消） */
export async function toggleFavorite(
  articleId: number,
  auth: AuthContext,
): Promise<{ ok: boolean; active: boolean; count: number }> {
  return toggleJoin('favorite', articleId, auth);
}

/** 单篇文章的点赞 / 收藏状态（详情页用） */
export async function getArticleFlags(
  articleId: number,
  auth?: AuthContext,
): Promise<{ isLiked: boolean; isFavorited: boolean }> {
  const flags = await personalFlags(auth, [BigInt(articleId)]);
  return flags.get(articleId) ?? { isLiked: false, isFavorited: false };
}

/**
 * 记录浏览历史 + 浏览量 +1。
 *
 * 浏览量每次访问都自增；历史行按 (userId, articleId) 唯一，
 * 重复访问只刷新 createdAt 把该条顶到最前，不产生多条记录。
 * 匿名用户不写历史（没有 userId），只累加浏览量。
 */
export async function recordArticleView(articleId: number, auth?: AuthContext): Promise<void> {
  const db = getDb();
  if (!db || !articleId) return;

  const userId = await userIdOfSession(auth?.token);

  try {
    // 浏览量变化不属于正文编辑，也不应打断审核来源追踪。
    const updated = await db.$executeRaw`UPDATE articles SET views = views + 1 WHERE id = ${BigInt(articleId)} AND status = 'PUBLISHED'`;
    if (updated === 0) return;

    if (userId) {
      await db.browseHistory.upsert({
        where: { userId_articleId: { userId: BigInt(userId), articleId: BigInt(articleId) } },
        create: { userId: BigInt(userId), articleId: BigInt(articleId) },
        update: { createdAt: new Date() },
      });
    }

    await trackRead(userId ? BigInt(userId) : null, articleId).catch(()=>{});
    // 浏览量变了，详情缓存要失效（列表页按时间排序，views 不影响列表内容）
    await cacheDel(cacheKey.article(articleId));
  } catch {
    // 浏览记录是附属行为，失败不应影响页面渲染
  }
}

async function articlesByJoin(
  table: 'like' | 'favorite',
  query: { page?: number; limit?: number },
  auth: AuthContext,
): Promise<Paged<Article>> {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  const limit = Math.min(Math.max(intOf(query.limit) || PAGE_SIZE, 1), 100);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db || !userId) return emptyPaged<Article>(limit);

  if (table === 'like') {
    const where = { userId: BigInt(userId), article: { status: 'PUBLISHED' } };
    const [rows, total] = await Promise.all([
      db.articleLike.findMany({
        where,
        include: { article: { include: ARTICLE_INCLUDE } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.articleLike.count({ where }),
    ]);
    const articles = rows.map((row) => M.mapArticle(row.article, { isLiked: true }));
    await applyNsfwMedia(articles, auth);
    return paged(articles, total, page, limit);
  }

  const where = { userId: BigInt(userId), article: { status: 'PUBLISHED' } };
  const [rows, total] = await Promise.all([
    db.favorite.findMany({
      where,
      include: { article: { include: ARTICLE_INCLUDE } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    db.favorite.count({ where }),
  ]);
  const articles = rows.map((row) => M.mapArticle(row.article, { isFavorited: true }));
  await applyNsfwMedia(articles, auth);
  return paged(articles, total, page, limit);
}

export async function getLikedArticles(
  query: { page?: number; limit?: number },
  auth: AuthContext,
): Promise<Paged<Article>> {
  return articlesByJoin('like', query, auth);
}

export async function getFavoritedArticles(
  query: { page?: number; limit?: number },
  auth: AuthContext,
): Promise<Paged<Article>> {
  return articlesByJoin('favorite', query, auth);
}

// ---------------------------------------------------------------- 交易

export async function createMembershipOrder(plan: string, auth: AuthContext) {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId) return { ok: false, orderId: undefined as number | undefined };

  const config = await getPublicConfig();
  const priceKey = `membership_price_${plan}` as keyof SiteConfig;
  const amount = Number(config[priceKey] ?? 0) || 0;
  if (amount <= 0) return { ok: false, message: '该套餐未开放购买' };

  const order = await db.order.create({
    data: {
      orderNo: `CF${Date.now()}${Math.floor(Math.random() * 1000)}`,
      userId: BigInt(userId),
      plan,
      amount,
      status: 'PENDING',
    },
  });

  return { ok: true, orderId: Number(order.id) };
}

/** 套餐 → 时长（月）。lifetime 用 -1 表示永久。 */
const PLAN_MONTHS: Record<string, number> = {
  '1m': 1,
  '3m': 3,
  '6m': 6,
  '12m': 12,
  lifetime: -1,
};

/**
 * 开通 / 续费会员。
 * 已是会员且未过期时在原到期日上顺延，否则从现在起算；
 * 永久会员把到期日写 null 并置 isMember=true。
 */
function nextMembershipEnd(current: Date | null, months: number): Date | null {
  if (months < 0) return null; // 永久
  const base = current && current.getTime() > Date.now() ? new Date(current) : new Date();
  const end = new Date(base);
  end.setMonth(end.getMonth() + months);
  return end;
}

/**
 * 支付成功履约（幂等）。
 *
 * 三渠道的异步回调可能重复推送（网关在没收到 success 应答时会重试），
 * 因此这里用「一条 updateMany where status=PENDING」来做乐观锁：
 * 只有把订单从 PENDING 改成 PAID 的那一次调用（count=1）才继续开通会员，
 * 重复回调 count=0 直接返回，不会重复加会员、不会重复记流水。
 */
export async function fulfillOrder(
  orderNo: string,
  opts: { tradeNo?: string; amount?: string; paymentMethod?: string } = {},
): Promise<{ ok: boolean; message?: string; alreadyPaid?: boolean }> {
  const db = getDb();
  if (!db) return { ok: false, message: '数据库不可用' };

  const order = await db.order.findUnique({ where: { orderNo } });
  if (!order) return { ok: false, message: '订单不存在' };

  if (order.status === 'PAID') return { ok: true, alreadyPaid: true };

  // 金额校验（网关回传金额必须与订单一致，防止篡改）
  if (opts.amount !== undefined) {
    const paid = Number(opts.amount);
    const expect = Number(order.amount);
    if (!Number.isFinite(paid) || paid !== expect) {
      return { ok: false, message: `金额不匹配：订单 ${expect}，回调 ${paid}` };
    }
  }

  const now = new Date();
  const months = PLAN_MONTHS[order.plan ?? ''] ?? 1;

  if (order.status !== 'PENDING') return { ok: false, message: '订单状态不可支付' };
  const claimed = await db.$transaction(async (tx) => {
    const updated = await tx.order.updateMany({
      where: { id: order.id, status: 'PENDING' },
      data: { status: 'PAID', paidAt: now, paymentMethod: opts.paymentMethod },
    });
    if (!updated.count) return false;
    await tx.payment.updateMany({
      where: { orderId: order.id, status: 'PENDING', paymentMethod: opts.paymentMethod },
      data: { status: 'PAID', paidAt: now, tradeNo: opts.tradeNo },
    });
    await tx.payment.updateMany({
      where: { orderId: order.id, status: 'PENDING' },
      data: { status: 'CANCELLED' },
    });
    // Lock before calculating renewal so two different orders cannot lose a month.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${order.userId} FOR UPDATE`;
    const user = await tx.user.findUniqueOrThrow({ where: { id: order.userId } });
    const lifetime = user.isMember && !user.membershipEnd;
    await tx.user.update({
      where: { id: user.id },
      data: {
        isMember: true,
        membershipEnd: lifetime ? null : nextMembershipEnd(user.membershipEnd, months),
      },
    });
    await tx.walletTransaction.create({
      data: {
        userId: user.id,
        amount: order.amount.negated(),
        type: 'membership',
        remark: '会员 ' + order.plan + ' · ' + orderNo,
      },
    });
    await notify(tx, user.id, 'SYSTEM', '会员订单已支付', orderNo);
    const rate = Number((await tx.config.findUnique({ where: { key: 'commission_rate' } }))?.value);
    if (user.invitedById && user.invitedById !== user.id && rate > 0 && rate <= 1) {
      const amount = order.amount.mul(rate).toDecimalPlaces(2);
      if (amount.gt(0)) {
        await tx.user.update({
          where: { id: user.invitedById },
          data: { wallet: { increment: amount } },
        });
        await tx.walletTransaction.create({
          data: {
            userId: user.invitedById,
            amount,
            type: 'commission',
            remark: '邀请佣金 · ' + orderNo,
          },
        });
        await notify(tx, user.invitedById, 'SYSTEM', '邀请佣金到账', '¥' + amount.toFixed(2));
      }
    }
    return true;
  });
  if (!claimed)
    return {
      ok: (await db.order.findUnique({ where: { id: order.id } }))?.status === 'PAID',
      alreadyPaid: true,
    };
  await cacheDel(cacheKey.user(Number(order.userId)));
  return { ok: true };
}

export async function createPayment(
  body: { orderId: number; paymentMethod: string; type?: string; returnUrl?: string },
  auth: AuthContext,
) {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  if (!db || !userId) return { ok: false, message: '未登录' };

  const order = await db.order.findUnique({ where: { id: BigInt(intOf(body.orderId)) } });
  if (!order || order.status !== 'PENDING' || Number(order.userId) !== userId)
    return { ok: false, message: '订单不存在' };

  // 渠道实现（未启用 / 凭证不全时返回 null，给出可读提示而不是抛错）
  const method = String(body.paymentMethod || '').toUpperCase();
  const channel = await getChannel(method);
  if (!channel) {
    return { ok: false, message: '该支付渠道未启用或尚未配置凭证' };
  }

  const cfg = await loadPaymentConfig();
  // 回调地址：优先用配置里的全局回调，否则按 returnUrl 的来源推一个默认值
  let origin = '';
  try {
    origin = body.returnUrl ? new URL(body.returnUrl).origin : '';
  } catch {
    origin = '';
  }
  const notifyBase = cfg.notifyUrl || (origin ? `${origin}/api/pay/notify` : '');
  if (!notifyBase) {
    return { ok: false, message: '未配置支付回调地址（payment_notify_url）' };
  }
  const returnUrl = body.returnUrl || cfg.returnUrl || '';

  const subject = `会员开通 - ${order.plan ?? ''}`;
  const result = await channel.create({
    orderNo: order.orderNo,
    amount: Number(order.amount).toFixed(2),
    subject,
    returnUrl,
    notifyUrl: notifyBase,
    subType: body.type,
  });

  if (!result.ok || !result.action) {
    return { ok: false, message: result.message ?? '创建支付失败' };
  }

  // 落库：订单记渠道，支付单记「待支付」并保存交给前端的付款方式
  const actionInfo = result.action;

  // 扫码渠道：把二维码内容串在服务端渲染成 data URL，前端直接 <img>，
  // 免得为一张二维码往浏览器打包整个 qrcode 库。
  let frontAction: typeof actionInfo = actionInfo;
  if (actionInfo.kind === 'qrcode') {
    try {
      const { default: QRCode } = await import('qrcode');
      const dataUrl = await QRCode.toDataURL(actionInfo.url, {
        width: 240,
        margin: 1,
        errorCorrectionLevel: 'M',
      });
      frontAction = { kind: 'qrcode', url: dataUrl };
    } catch (error) {
      console.warn('[payment] 二维码生成失败，回退为内容串', error);
    }
  }

  const paymentUrl =
    actionInfo.kind === 'redirect'
      ? actionInfo.url
      : actionInfo.kind === 'qrcode'
        ? actionInfo.url
        : undefined;

  await db.$transaction([
    db.order.update({
      where: { id: order.id, status: 'PENDING' },
      data: { paymentMethod: method },
    }),
    db.payment.create({
      data: {
        orderId: order.id,
        paymentMethod: method,
        amount: order.amount,
        status: 'PENDING',
        paymentUrl: paymentUrl ?? null,
      },
    }),
  ]);

  return {
    ok: true,
    paymentUrl,
    action: frontAction,
    orderId: Number(order.id),
    orderNo: order.orderNo,
    message: '下单成功，请完成支付',
  };
}

export async function getOrders(
  query: { page?: number; limit?: number; status?: string },
  auth: AuthContext,
): Promise<Paged<Order>> {
  const db = getDb();
  const userId = await userIdOfSession(auth.token);
  const limit = Math.min(Math.max(intOf(query.limit) || PAGE_SIZE, 1), 100);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db || !userId) return emptyPaged<Order>(limit);

  const where: Record<string, unknown> = { userId: BigInt(userId) };
  if (query.status) where.status = query.status;

  const [rows, total] = await Promise.all([
    db.order.findMany({
      where,
      include: { user: true },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    db.order.count({ where }),
  ]);

  return paged(
    rows.map((row) => orderSchema.parse(M.mapOrder(row))),
    total,
    page,
    limit,
  );
}

// ---------------------------------------------------------------- 上传

const UPLOAD_ROOT = path.resolve(process.cwd(), 'uploads');
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  // 前端不再转码这些格式（浏览器没有对应编码器），原样上传到这里由 sharp 处理；
  // 显式登记才能让 sourceExt / sourceMime 都拿到正确值，而不是退回文件名后缀猜测。
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
};

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};

export async function uploadFile(file: File, auth: AuthContext) {
  const userId = await userIdOfSession(auth.token);
  if (!userId) return { ok: false, url: undefined as string | undefined, message: '未登录' };
  return saveUpload(file);
}

/** saveUpload 的统一返回形状（落盘 / 去重命中 / 失败共用，便于调用方读取 message） */
interface SaveUploadResult {
  ok: boolean;
  url?: string;
  message?: string;
  dedup?: boolean;
  storage?: string;
  backendId?: string;
  fallback?: boolean;
  converted?: boolean;
  originalSize?: number;
  size?: number;
}

/**
 * 同一份内容的并发上传去重：批量上传里几张相同的图同时进来时，
 * 只让第一个真正落盘，其余 await 同一个 Promise 拿同一个 URL。
 * 与 remote.ts 的 inflight 同理——查库去重挡不住「都还没落盘」的并发窗口。
 */
const uploadInflight = new Map<string, Promise<SaveUploadResult>>();

/**
 * 保存一个上传文件并返回可访问 URL。
 *
 * 具体存本地 uploads/ 还是多 S3，由站点配置 storage_mode 决定
 * （见 lib/storage）；这里只负责大小校验与媒体库登记。
 * 与 uploadFile 共用同一套逻辑，区别只在于不做会话校验——
 * 调用方（如 /api/ingest/upload）需自行完成鉴权。
 *
 * 内容去重：先按原文件字节的 SHA-256 查媒体库，命中则直接复用已存 URL，
 * 跳过压缩与落盘（也顺带省掉最耗时的 sharp 编码，避免网关超时）。
 */
export async function saveUpload(file: File): Promise<SaveUploadResult> {
  if (file.size > MAX_UPLOAD_BYTES)
    return { ok: false, url: undefined as string | undefined, message: '文件超过 20MB' };

  const raw = Buffer.from(await file.arrayBuffer());
  const contentHash = createHash('sha256').update(raw).digest('hex');

  // 同一 hash 的请求（含查库 + 落盘）合并成一个任务：
  // 先到的负责查库/落盘，后到的直接 await 同一个 Promise，
  // 避免「查库 miss → 另一个请求已落盘 → 自己又落一份」的竞态。
  const pending = uploadInflight.get(contentHash);
  if (pending) {
    const result = await pending;
    return { ...result, dedup: true };
  }

  const task = withLease('upload:' + contentHash, async () => {
    // 已落盘的相同内容：直接复用旧 URL，跳过压缩与落盘
    const existing = await findMediaByHash(contentHash);
    if (existing) {
      return {
        ok: true as const,
        url: existing,
        dedup: true,
        message: undefined,
        originalSize: raw.length,
        size: raw.length,
      };
    }
    return saveUploadCore(file, raw, contentHash);
  });

  uploadInflight.set(contentHash, task);
  try {
    return await task;
  } finally {
    uploadInflight.delete(contentHash);
  }
}

/** 真正落盘：压缩 → 存存储 → 登记媒体库（带 contentHash）。仅由 saveUpload 调用。 */
async function saveUploadCore(file: File, raw: Buffer, contentHash: string): Promise<SaveUploadResult> {
  const sourceExt = (MIME_EXT[file.type] ?? file.name.split('.').pop() ?? 'bin').toLowerCase();
  const sourceMime = file.type || EXT_MIME[sourceExt] || 'application/octet-stream';

  // 上传即压缩：位图统一转 AVIF（动图 / SVG / sharp 解不了的保持原样）。
  // 早前这里是原样落盘，用户传 20MB PNG 就真存 20MB PNG。
  const optimized = await optimizeUploadImage(raw, sourceExt, sourceMime);
  if (!optimized.converted && optimized.skipped) {
    console.log(`[upload] ${file.name || sourceMime} 未转 AVIF：${optimized.skipped}`);
  }

  const stored = await storeImage({
    buffer: optimized.buffer,
    ext: optimized.ext,
    mime: optimized.mime,
    filename: file.name || undefined,
  });
  if (!stored.ok || !stored.url) {
    return {
      ok: false as const,
      url: undefined as string | undefined,
      message: stored.message ?? '上传失败',
    };
  }

  const url = stored.url;

  // 登记进媒体库（失败不影响上传本身）
  await registerMediaAsset({
    url,
    filename: file.name || url.split('/').pop() || 'image',
    mime: optimized.mime,
    size: optimized.size,
    width: optimized.width,
    height: optimized.height,
    role: 'OTHER',
    contentHash,
  }).catch(() => null);

  return {
    ok: true as const,
    url,
    storage: stored.storage,
    backendId: stored.backendId,
    fallback: stored.fallback,
    // 便于前端/采集工具感知压缩效果
    converted: optimized.converted,
    originalSize: optimized.originalSize,
    size: optimized.size,
  };
}

export const UPLOADS_DIR = UPLOAD_ROOT;

/**
 * 文章保存后把封面 + 图集登记进媒体库。
 * 封面标 COVER、图集标 GALLERY，并回链 articleId，供后台媒体管理统一查看/分级。
 */
async function registerSavedArticleMedia(
  articleId: number,
  cover: unknown,
  images: string[],
): Promise<void> {
  const items: Array<{ url: string; role: 'COVER' | 'GALLERY' }> = [];
  const coverUrl = typeof cover === 'string' ? cover.trim() : '';
  if (coverUrl) items.push({ url: coverUrl, role: 'COVER' });
  for (const url of images) {
    if (url && url !== coverUrl) items.push({ url, role: 'GALLERY' });
  }
  if (items.length === 0) return;
  await registerMediaBatch(items, articleId);
}

// ---------------------------------------------------------------- 后台通用列表 / 写操作

function adminWhere(pathName: string, query: Record<string, unknown>) {
  const keyword = typeof query.q === 'string' ? query.q.trim() : '';
  const where: Record<string, unknown> = {};

  switch (pathName) {
    case '/user':
      if (keyword)
        where.OR = [
          { username: { contains: keyword, mode: 'insensitive' } },
          { nickname: { contains: keyword, mode: 'insensitive' } },
          { email: { contains: keyword, mode: 'insensitive' } },
        ];
      if (query.status) where.status = query.status;
      break;
    case '/category':
      if (keyword) where.name = { contains: keyword, mode: 'insensitive' };
      break;
    case '/article':
      if (keyword) Object.assign(where, articleSearch(keyword));
      if (query.status) where.status = query.status;
      break;
    case '/parody':
      if (keyword) Object.assign(where, workSearch(keyword));
      break;
    case '/character':
      if (keyword) Object.assign(where, characterSearch(keyword));
      if (query.workId) where.workId = BigInt(intOf(query.workId));
      break;
    case '/order':
      if (keyword) where.orderNo = { contains: keyword, mode: 'insensitive' };
      if (query.status) where.status = query.status;
      break;
    case '/payment/user':
      if (keyword) {
        const match = { contains: keyword, mode: 'insensitive' };
        where.OR = [{ tradeNo: match }, { order: { is: { orderNo: match } } }];
      }
      break;
    case '/comment':
      if (keyword) where.content = { contains: keyword, mode: 'insensitive' };
      if (query.status) where.status = query.status;
      if (query.commentId) where.id = BigInt(String(query.commentId));
      break;
    case '/permission':
      if (keyword) where.code = { contains: keyword, mode: 'insensitive' };
      break;
    case '/role':
      if (keyword) where.name = { contains: keyword, mode: 'insensitive' };
      break;
    case '/config':
      where.NOT = { key: WEIBO_SESSION_CONFIG };
      if (keyword) where.key = { contains: keyword, mode: 'insensitive' };
      break;
    default:
      break;
  }

  return where;
}

export async function adminList<T>(
  pathName: string,
  query: Record<string, unknown>,
  auth: AuthContext,
  options: { method?: string; body?: unknown } = {},
): Promise<Paged<T>> {
  void auth;
  void options;
  const db = getDb();
  const limit = Math.min(Math.max(intOf(query.limit) || 10, 1), 200);
  const page = Math.max(intOf(query.page) || 1, 1);
  if (!db) return emptyPaged<T>(limit);

  const where = adminWhere(pathName, query);
  const skip = (page - 1) * limit;
  const manualOrder = [{ sort: 'asc' as const }, { id: 'desc' as const }];
  const recentOrder = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

  let rows: unknown[] = [];
  let total = 0;

  switch (pathName) {
    case '/user': {
      [rows, total] = await Promise.all([
        db.user.findMany({
          where,
          include: { roles: { include: { role: true } } },
          orderBy: recentOrder,
          skip,
          take: limit,
        }),
        db.user.count({ where }),
      ]);
      rows = (rows as any[]).map((row) => ({
        ...toJson(row),
        roles: row.roles.map((item: any) => toJson(item.role)),
      }));
      break;
    }
    case '/category': {
      [rows, total] = await Promise.all([
        db.category.findMany({
          where,
          include: { _count: { select: { articles: true } } },
          orderBy: manualOrder,
          skip,
          take: limit,
        }),
        db.category.count({ where }),
      ]);
      rows = (rows as any[]).map((row) => ({
        ...toJson(row),
        articleCount: row._count.articles,
      }));
      break;
    }
    case '/article': {
      [rows, total] = await Promise.all([
        db.article.findMany({
          where,
          include: { author: true, coser: true, work: true, character: { select: { id: true, name: true } } },
          orderBy: recentOrder,
          skip,
          take: limit,
        }),
        db.article.count({ where }),
      ]);
      rows = (rows as any[]).map(toJson);
      break;
    }
    case '/parody': {
      [rows, total] = await Promise.all([
        db.work.findMany({
          where,
          include: {
            characters: { select: { id: true, name: true } },
            _count: { select: { articles: true } },
          },
          orderBy: manualOrder,
          skip,
          take: limit,
        }),
        db.work.count({ where }),
      ]);
      rows = (rows as any[]).map((row) => ({
        ...toJson(row),
        characters: row.characters.map((item: any) => item.name),
        articleCount: row._count.articles,
      }));
      break;
    }
    case '/character': {
      [rows, total] = await Promise.all([
        db.character.findMany({
          where,
          include: { work: true, _count: { select: { articles: true } } },
          orderBy: manualOrder,
          skip,
          take: limit,
        }),
        db.character.count({ where }),
      ]);
      rows = (rows as any[]).map((row) => ({
        ...toJson(row),
        articleCount: row._count?.articles ?? 0,
      }));
      break;
    }
    case '/order': {
      [rows, total] = await Promise.all([
        db.order.findMany({
          where,
          include: { user: true },
          orderBy: recentOrder,
          skip,
          take: limit,
        }),
        db.order.count({ where }),
      ]);
      rows = (rows as any[]).map(toJson);
      break;
    }
    case '/payment/user': {
      [rows, total] = await Promise.all([
        db.payment.findMany({
          where,
          include: { order: { include: { user: true } } },
          orderBy: recentOrder,
          skip,
          take: limit,
        }),
        db.payment.count({ where }),
      ]);
      rows = (rows as any[]).map((row) => {
        const json = toJson(row);
        json.user = json.order?.user ?? null;
        json.orderNo = json.order?.orderNo ?? null;
        return json;
      });
      break;
    }
    case '/comment': {
      [rows, total] = await Promise.all([
        db.comment.findMany({
          where,
          include: { user: true, article: true, _count: { select: { replies: true } } },
          orderBy: recentOrder,
          skip,
          take: limit,
        }),
        db.comment.count({ where }),
      ]);
      rows = (rows as any[]).map((row) => {
        const json = toJson(row);
        json.author = json.user;
        json.replyCount = json._count?.replies ?? 0;
        return json;
      });
      break;
    }
    case '/permission': {
      [rows, total] = await Promise.all([
        db.permission.findMany({ where, orderBy: { id: 'asc' }, skip, take: limit }),
        db.permission.count({ where }),
      ]);
      rows = (rows as any[]).map(toJson);
      break;
    }
    case '/role': {
      [rows, total] = await Promise.all([
        db.role.findMany({ where, orderBy: { id: 'asc' }, skip, take: limit }),
        db.role.count({ where }),
      ]);
      rows = (rows as any[]).map(toJson);
      break;
    }
    case '/config': {
      [rows, total] = await Promise.all([
        db.config.findMany({ where, orderBy: { id: 'asc' }, skip, take: limit }),
        db.config.count({ where }),
      ]);
      rows = (rows as any[]).map(toJson);
      break;
    }
    default:
      return emptyPaged<T>(limit);
  }

  return paged(rows as T[], total, page, limit);
}

/** 后台写操作：create / update / delete */
export async function adminRequest<T>(
  pathName: string,
  options: { method?: string; body?: unknown },
): Promise<T | null> {
  const db = getDb();
  const method = (options.method ?? 'POST').toUpperCase();
  const body = (options.body ?? {}) as Record<string, unknown>;
  if (!db) return null;

  const hasManualOrder =
    pathName === '/category' || pathName === '/parody' || pathName === '/character';
  const sort = hasManualOrder && method !== 'DELETE' && body.sort !== undefined
    ? Number(body.sort)
    : undefined;
  if (sort !== undefined && (!Number.isInteger(sort) || sort < -2147483648 || sort > 2147483647)) {
    return null;
  }

  const id = intOf(body.id);

  const pick = (fields: string[]) => {
    const out: Record<string, unknown> = {};
    for (const key of fields) {
      if (body[key] !== undefined && body[key] !== '') out[key] = body[key];
    }
    return out;
  };

  const del = async (delegate: string) => {
    const client = (db as unknown as Record<string, any>)[delegate];
    await client.delete({ where: { id: BigInt(id) } });
    return { id } as T;
  };

  switch (pathName) {
    case '/user': {
      if (method === 'DELETE') return del('user');
      if (method === 'PATCH') {
        const data = pick(['nickname', 'email', 'phone', 'avatar', 'status', 'wallet', 'points']);
        if (typeof body.password === 'string' && body.password) {
          data.passwordHash = await hashPassword(body.password);
        }
        if (body.membershipExpiredAt !== undefined) {
          data.membershipEnd = body.membershipExpiredAt
            ? new Date(String(body.membershipExpiredAt))
            : null;
          data.isMember = Boolean(body.membershipExpiredAt);
        }
        const row = await db.$transaction(async (tx) => {
          const userId = BigInt(id);
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
          const before = await tx.user.findUniqueOrThrow({ where: { id: userId } });
          const saved = await tx.user.update({ where: { id: userId }, data });
          if (!before.wallet.eq(saved.wallet))
            await tx.walletTransaction.create({
              data: {
                userId,
                amount: saved.wallet.minus(before.wallet),
                type: 'adjustment',
                remark: '后台调整',
              },
            });
          if (before.points !== saved.points)
            await tx.pointsEntry.create({
              data: {
                userId,
                points: saved.points - before.points,
                name: '后台调整',
                event: 'adjust:' + crypto.randomUUID(),
              },
            });
          return saved;
        });
        return toJson(row);
      }
      const username = String(body.username ?? '').trim();
      const password = String(body.password ?? '');
      if (!username || !password) return null;
      const row = await db.user.create({
        data: {
          username,
          nickname: String(body.nickname ?? username) || username,
          avatar: String(body.avatar || (await getPublicConfig()).user_default_avatar || '') || null,
          email: body.email ? String(body.email) : null,
          phone: body.phone ? String(body.phone) : null,
          passwordHash: await hashPassword(password),
        },
      });
      return toJson(row);
    }

    case '/category': {
      if (method === 'DELETE') return del('category');
      const data = await localizeProfileImages(
        pick(['name', 'description', 'avatar', 'cover', 'background', 'slug', 'status']),
      );
      if (sort !== undefined) data.sort = sort;
      if (typeof body.nsfwAllArticles === 'boolean') data.nsfwAllArticles = body.nsfwAllArticles;
      if (method === 'PATCH') {
        const row = await db.category.update({ where: { id: BigInt(id) }, data });
        return toJson(row);
      }
      const row = await db.category.create({ data: { name: String(body.name ?? ''), ...data } });
      return toJson(row);
    }

    case '/parody': {
      if (method === 'DELETE') return del('work');
      const data = await localizeProfileImages(
        pick(['name', 'description', 'cover', 'avatar', 'background', 'status']),
      );
      if (typeof body.aliases === 'string') data.aliases = mergeAliases(String(body.name ?? ''), body.aliases);
      if (sort !== undefined) data.sort = sort;
      if (method === 'PATCH') {
        const row = await db.work.update({ where: { id: BigInt(id) }, data });
        return toJson(row);
      }
      const { row, castCount } = await createWorkWithCast(db, { name: String(body.name ?? ''), ...data });
      return toJson({ ...row, castCount });
    }

    case '/character': {
      if (method === 'DELETE') return del('character');
      const data = await localizeProfileImages(pick(['name', 'description', 'avatar', 'background']));
      if (typeof body.aliases === 'string') data.aliases = mergeAliases(String(body.name ?? ''), body.aliases);
      if (sort !== undefined) data.sort = sort;
      if (body.workId !== undefined)
        data.workId = intOf(body.workId) ? BigInt(intOf(body.workId)) : null;
      if (method === 'PATCH') {
        const row = await db.character.update({ where: { id: BigInt(id) }, data });
        return toJson(row);
      }
      const row = await db.character.create({ data: { name: String(body.name ?? ''), ...data } });
      return toJson(row);
    }

    case '/article': {
      if (method === 'DELETE') {
        const { row, removed } = await db.$transaction(async tx => {
          const row = await tx.article.delete({
            where: { id: BigInt(id) },
            select: { ...indexNowArticleSelect, mediaAssets: { select: { url: true } } },
          });
          const urls = new Set([...row.images, ...row.mediaAssets].map(item => item.url));
          if (row.cover) urls.add(row.cover);
          const removed = await pruneArticleMedia(tx, [...urls].filter(Boolean));
          return { row, removed };
        }, { isolationLevel: 'Serializable', timeout: 30000 });
        await cacheInvalidate('article:');
        if (isPublicArticle(row)) void submitIndexNowDeletion(row);
        await removeStoredImages(removed);
        return { id } as T;
      }

      const newTitle = method === 'PATCH' ? '' : normalizeNewArticleTitle(String(body.title ?? ''));
      if (method !== 'PATCH' && !newTitle) return null;

      const images = Array.isArray(body.images)
        ? [...new Set(body.images.map((url) => typeof url === 'string' ? url.trim() : '').filter(Boolean))]
        : [];
      const downloads = Array.isArray(body.downloads)
        ? (body.downloads as Array<Record<string, unknown>>).filter((item) => item?.url)
        : [];

      // 表单允许直接填名字（来自 X 等站外来源的 Coser / 角色）：
      // 按名字查重，找不到才新建，避免每次都要先跳去管理页建实体。
      const coserName = clean(body.coserName).slice(0, 80);
      const characterName = clean(body.characterName).slice(0, 120);
      let resolvedCoserId: bigint | null = null;
      let resolvedCharacterId: bigint | null = null;

      if (coserName) {
        resolvedCoserId = (await ensureCategory(db, coserName)).row.id;
      }
      if (characterName) {
        let workId: bigint | null = null;
        if (body.workId !== undefined) {
          const value = intOf(body.workId);
          workId = value ? BigInt(value) : null;
        } else if (method === 'PATCH' && id) {
          // 编辑态没传作品时，角色仍要挂在文章当前的作品下
          const current = await db.article.findUnique({
            where: { id: BigInt(id) },
            select: { workId: true },
          });
          workId = current?.workId ?? null;
        }
        resolvedCharacterId = (await ensureCharacter(db, characterName, workId)).row.id;
      }

      const data: Record<string, unknown> = pick([
        'title',
        'summary',
        'content',
        'cover',
        'status',
        'type',
        'viewPrice',
      ]);
      for (const key of [
        'requireLogin',
        'requireFollow',
        'requirePayment',
        'requireMembership',
        'listRequireLogin',
      ]) {
        if (body[key] !== undefined) data[key] = Boolean(body[key]);
      }
      const manualNsfw = typeof body.isNsfw === 'boolean';
      if (manualNsfw) {
        data.isNsfw = body.isNsfw;
        data.nsfwManual = true;
      }
      for (const key of ['coserId', 'workId', 'characterId']) {
        if (body[key] !== undefined) {
          const value = intOf(body[key]);
          data[key] = value ? BigInt(value) : null;
        }
      }
      // 显式 id 优先；只填了名字才用 find-or-create 的结果
      if (resolvedCoserId) data.coserId = resolvedCoserId;
      if (resolvedCharacterId) data.characterId = resolvedCharacterId;
      if (body.viewPrice !== undefined) data.viewPrice = Number(body.viewPrice) || 0;
      data.imageCount = images.length;
      const settings = await getPublicConfig();
      if (method !== 'PATCH' && body.authorId) data.authorId = BigInt(String(body.authorId));
      if (method !== 'PATCH' && data.isNsfw === undefined)
        data.isNsfw = settings.content_default_nsfw === true;
      const requiresAudit = settings.audit_article_enabled && data.status === 'PUBLISHED';
      const current = method === 'PATCH' && requiresAudit
        ? await db.article.findUnique({ where: { id: BigInt(id) }, select: articleIndexabilitySelect })
        : null;
      if (requiresAudit) {
        if (current?.status !== 'PENDING') data.status = 'PENDING';
      }

      if (method === 'PATCH') {
        const row = await db.article.update({
          where: { id: BigInt(id) },
          include: { coser: articleIndexabilitySelect.coser },
          data: {
            ...data,
            images: { deleteMany: {}, create: images.map((url, index) => ({ url, sort: index })) },
            downloads: {
              deleteMany: {},
              create: downloads.map((item) => ({
                type: String(item.type ?? 'other'),
                url: String(item.url),
                password: item.password ? String(item.password) : null,
                extractionCode: item.extractionCode ? String(item.extractionCode) : null,
              })),
            },
          },
        });
        await cacheInvalidate('article:');
        // 把封面 + 图集登记进媒体库（幂等；显式传入 articleId 以确保回链正确）
        // await：确保媒体记录先于审核回填存在（worker 侧 upsert 兜底，这里避免竞态）
        await registerSavedArticleMedia(id, row.cover, images).catch(() => {});
        // 入队写入完成后再返回，模型识别由后台任务异步执行。
        if (row.status === 'PUBLISHED' || row.status === 'PENDING') {
          const job = await enqueueArticleModeration(id);
          if (job.skipped && row.status === 'PUBLISHED') {
            await autoFillCoserImages(db, row.coserId);
            if (settings.seo_indexnow_enabled && isPublicArticle(row)) void submitIndexNowArticle(row.id);
          }
        }
        return toJson(row);
      }

      const row = await db.article.create({
        include: { coser: articleIndexabilitySelect.coser },
        data: {
          ...(data as object),
          title: newTitle,
          cover: (typeof body.cover === 'string' && body.cover.trim()) || images[0] || null,
          status: String(data.status ?? 'DRAFT'),
          images: { create: images.map((url, index) => ({ url, sort: index })) },
          downloads: {
            create: downloads.map((item) => ({
              type: String(item.type ?? 'other'),
              url: String(item.url),
              password: item.password ? String(item.password) : null,
              extractionCode: item.extractionCode ? String(item.extractionCode) : null,
            })),
          },
        },
      });
      await cacheDel(cacheKey.articleList(''));
      await registerSavedArticleMedia(Number(row.id), row.cover, images).catch(() => {});
      if (row.status === 'PUBLISHED' || row.status === 'PENDING') {
        const job = await enqueueArticleModeration(Number(row.id));
        if (job.skipped && row.status === 'PUBLISHED') {
          await autoFillCoserImages(db, row.coserId);
          if (settings.seo_indexnow_enabled && isPublicArticle(row)) void submitIndexNowArticle(row.id);
        }
      }
      return toJson(row);
    }

    case '/order': {
      if (method === 'PATCH') {
        const row = await db.order.update({
          where: { id: BigInt(id) },
          data: pick(['status', 'paymentMethod', 'remark']),
        });
        return toJson(row);
      }
      return null;
    }

    case '/payment/user': {
      if (method === 'PATCH') {
        const row = await db.payment.update({
          where: { id: BigInt(id) },
          data: pick(['status', 'tradeNo']),
        });
        return toJson(row);
      }
      return null;
    }

    case '/comment': {
      const row = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM comments WHERE id = ${BigInt(id)} FOR UPDATE`;
        const old = await tx.comment.findUniqueOrThrow({ where: { id: BigInt(id) } });
        const status = String(body.status ?? old.status);
        if (method !== 'DELETE' && !['VISIBLE', 'PENDING', 'HIDDEN'].includes(status))
          throw Error('未知评论状态');
        const saved =
          method === 'DELETE'
            ? await tx.comment.delete({ where: { id: old.id } })
            : await tx.comment.update({
                where: { id: old.id },
                data: { status, content: String(body.content ?? old.content) },
              });
        if (method !== 'DELETE' && old.status !== 'VISIBLE' && saved.status === 'VISIBLE')
          await notifyComment(tx, saved);
        await tx.$queryRaw`SELECT id FROM articles WHERE id = ${old.articleId} FOR UPDATE`;
        const count = await tx.comment.count({ where: { articleId: old.articleId, status: 'VISIBLE' } });
        await tx.article.update({ where: { id: old.articleId }, data: { commentCount: count } });
        return saved;
      });
      await cacheDel('comment:count:' + row.articleId, cacheKey.article(Number(row.articleId)));
      await cacheInvalidate('article:list');
      return toJson(row);
    }

    case '/role': {
      if (method === 'DELETE') return del('role');
      const data = pick(['name', 'label']);
      // 后台表单使用 displayName，落到 label 字段
      if (body.displayName !== undefined) data.label = String(body.displayName) || null;
      if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);
      if (method === 'PATCH') {
        const row = await db.role.update({ where: { id: BigInt(id) }, data });
        return toJson(row);
      }
      const row = await db.role.create({ data: { name: String(body.name ?? ''), ...data } });
      return toJson(row);
    }

    case '/permission': {
      if (method === 'DELETE') return del('permission');
      const data = pick(['code', 'name', 'group']);
      // 表单只有 name，code 缺失时用 name 兜底
      if (!data.code && body.name) data.code = String(body.name);
      if (method === 'PATCH') {
        const row = await db.permission.update({ where: { id: BigInt(id) }, data });
        return toJson(row);
      }
      const row = await db.permission.create({
        data: { code: String(body.code ?? body.name ?? ''), ...data },
      });
      return toJson(row);
    }

    case '/config': {
      if (method === 'DELETE') {
        const target = await db.config.findUnique({ where: { id: BigInt(id) }, select: { key: true } });
        if (!target || target.key === WEIBO_SESSION_CONFIG) return null;
        const row = await db.config.delete({ where: { id: BigInt(id) } });
        await cacheDel(cacheKey.siteConfig());
        return toJson(row);
      }
      const key = String(body.key ?? '');
      if (key === WEIBO_SESSION_CONFIG || retiredConfidenceKeys.has(key)) return null;
      const value = body.value === undefined ? '' : String(body.value);
      const row = await db.config.upsert({
        where: { key },
        create: { key, value, group: String(body.group ?? 'general') },
        update: { value },
      });
      await cacheDel(cacheKey.siteConfig());
      return toJson(row);
    }

    default:
      return null;
  }
}

export { parse } from './parse';
