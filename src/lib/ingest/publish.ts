import { normalizeNewArticleTitle } from '../article-title';
import { findTitleMatches } from '../db/article-title';
import { getPublicConfig } from '../api/endpoints';
import { articleIndexabilitySelect, isPublicArticle } from '../article-visibility';
import { cacheDel, cacheInvalidate, cacheKey } from '../cache';
import { getDb } from '../db/client';
import { clean, ensureCategory, ensureCharacter, ensureWork, type Db } from '../db/entities';
import { enqueueArticleModeration } from '../moderation';
import { autoFillCoserImages } from '../db/coser-images';
import { submitIndexNowArticle } from '../indexnow';

/**
 * 采集工具入库。
 *
 * 核心约定：**已经存在的分类 / 作品 / 角色一律复用，不重复创建**。
 * 站点里的「coser」页面查的就是 categories 表（getCoser → category），
 * 所以 coser 与分类是同一个实体，重复入库只会把同一张表挤出一堆同名行。
 * 文章同样按「标题 + 分类」判重，重复提交是更新而不是再建一篇。
 *
 * 顺序与覆盖约定（工具端倒序采集 → 旧→新 依次发布）：
 *   - 判重取 id 最大的那篇，重复采集只更新最近一条，不会去改写老文章；
 *   - createdAt 不动，文章在列表（createdAt desc）里的位置由首次发布决定；
 *   - 未开启人工审核时已发布的不降级为草稿，空图集/空下载/空标签不覆盖已有内容。
 * 这样后发布的新内容永远比先发布的旧内容"更新"，旧的盖不住新的。
 */

export interface IngestDownload {
  type?: string;
  url: string;
  password?: string;
  extractionCode?: string;
}

export interface IngestArticleInput {
  title?: string;
  sourceTitle?: string;
  summary?: string;
  content?: string;
  /** coser / 分类名（两者同表） */
  coser?: string;
  /** coser 资料：新建时写入，已有实体只补空字段 */
  coserAvatar?: string;
  coserBackground?: string;
  coserCover?: string;
  coserDescription?: string;
  /** 作品（番剧）名 */
  work?: string;
  /** 角色名，挂在 work 下 */
  character?: string;
  /** 角色资料：介绍 / 背景 / 头像 */
  characterDescription?: string;
  characterBackground?: string;
  characterAvatar?: string;
  tags?: string[];
  type?: string;
  isNsfw?: boolean;
  status?: string;
  cover?: string;
  images?: string[];
  downloads?: IngestDownload[];
}

export interface IngestResult {
  ok: boolean;
  message?: string;
  id?: number;
  url?: string;
  created?: boolean;
  status?: string;
  coserName?: string;
  coserFallback?: boolean;
  workName?: string;
  characterName?: string;
  /** 各实体是新建还是复用，便于工具端展示「没有重复建」 */
  entities?: Record<string, 'created' | 'reused'>;
}

/** 标签：name 有唯一约束，直接 upsert */
async function ensureTags(db: Db, names: string[]): Promise<bigint[]> {
  const ids: bigint[] = [];
  for (const raw of names) {
    const name = clean(raw).slice(0, 60);
    if (!name) continue;
    try {
      const row = await db.tag.upsert({ where: { name }, create: { name }, update: {} });
      ids.push(row.id);
    } catch {
      const found = await db.tag.findFirst({ where: { name } });
      if (found) ids.push(found.id);
    }
  }
  return ids;
}

/** 把图片 URL 去重去空，最多保留 300 张（够用且不撑爆单篇） */
function cleanImages(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of input) {
    const url = clean(item);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= 300) break;
  }
  return out;
}

function cleanDownloads(input: unknown): IngestDownload[] {
  if (!Array.isArray(input)) return [];
  const out: IngestDownload[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const url = clean(row.url);
    if (!url) continue;
    out.push({
      type: clean(row.type) || 'other',
      url,
      password: clean(row.password) || undefined,
      extractionCode: clean(row.extractionCode) || undefined,
    });
  }
  return out;
}

/**
 * 写入（或更新）一篇文章。
 *
 * 判重键：标题 + 分类。同一份资源重跑时命中已有文章，
 * 只替换图集与下载项，不会在站里堆出重复文章。
 */
export async function publishArticle(input: IngestArticleInput): Promise<IngestResult> {
  const db = getDb();
  if (!db) return { ok: false, message: '数据库不可用' };

  const review = clean(input.status) === 'PENDING';
  const title = review ? normalizeNewArticleTitle(clean(input.title)) : clean(input.title);
  if (!title) return { ok: false, message: '标题不能为空' };

  const entities: Record<string, 'created' | 'reused'> = {};

  let coserName = clean(input.coser).slice(0, 80);
  let coserFallback = false;
  let workName = clean(input.work).slice(0, 120);
  let characterName = clean(input.character).slice(0, 120);

  let coserId: bigint | null = null;
  let workId: bigint | null = null;
  let characterId: bigint | null = null;

  if (review) {
    const rows = await db.category.findMany({
      where: { status: 'ENABLED' },
      select: { id: true, name: true },
      orderBy: [{ sort: 'asc' }, { id: 'desc' }],
    });
    const first = rows[0];
    if (!first) return { ok: false, message: '请先在后台启用至少一个 Coser' };
    const normalize = (value: string) => normalizeNewArticleTitle(value.normalize('NFKC')).toLowerCase();
    const text = normalize(title);
    const match = rows.find(row => coserName && normalize(row.name) === normalize(coserName))
      ?? rows.filter(row => {
        const name = normalize(row.name);
        if (!name) return false;
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(text);
      }).sort((a, b) => b.name.length - a.name.length)[0];
    const selected = match ?? first;
    coserId = selected.id;
    coserName = selected.name;
    coserFallback = !match;
    entities.coser = 'reused';
  } else if (coserName) {
    const result = await ensureCategory(db, coserName, {
      description: input.coserDescription,
      avatar: input.coserAvatar,
      background: input.coserBackground,
      cover: input.coserCover,
    });
    coserId = result.row.id;
    entities.coser = result.state;
  }

  // 判重命中「最新」的那一条，而不是最早的那一条。
  // 早先取 id asc：同一 coser 有两篇同名文章时，重复采集会去改写最老的
  // 一篇，把它的图片/下载/标签换成新内容——看起来就是「旧的覆盖了新的」。
  // 旧版工具保留下划线。仅当原名规范化后完全一致，才将其纳入判重。
  const original = clean(input.sourceTitle) || clean(input.title);
  const titles = review && original !== title && normalizeNewArticleTitle(original) === title
    ? [title, original] : [title];
  const existing = await db.article.findFirst({
    where: {
      title: { in: titles, mode: 'insensitive' },
      ...(coserId ? { coserId } : {}),
    },
    orderBy: { id: 'desc' },
    include: {
      coser: articleIndexabilitySelect.coser,
      work: { select: { name: true } },
      character: { select: { name: true } },
    },
  });

  if (review && existing && existing.status !== 'PENDING') {
    return { ok: false, message: '同名文章已存在且不在待审队列，请在后台人工核对' };
  }

  // 重投待审稿时保留已有的人工选择，只推断缺失的关联。
  if (review && existing && !workName && !characterName) {
    workId = existing.workId;
    characterId = existing.characterId;
    workName = existing.work?.name ?? '';
    characterName = existing.character?.name ?? '';
    if (workId) entities.work = 'reused';
    if (characterId) entities.character = 'reused';
  }

  if (workName && !workId) {
    const result = await ensureWork(db, workName);
    workId = result.row.id;
    workName = result.row.name;
    entities.work = result.state;
  }

  if (characterName && !characterId) {
    const result = await ensureCharacter(db, characterName, workId, {
      description: input.characterDescription,
      avatar: input.characterAvatar,
      background: input.characterBackground,
    });
    characterId = result.row.id;
    characterName = result.row.name;
    entities.character = result.state;
  } else if (review && !characterId) {
    const match = await findTitleMatches(db, title, workId?.toString(), true);
    if (!workId && match.work) {
      workId = BigInt(match.work.id);
      workName = match.work.name;
      entities.work = 'reused';
    }
    if (match.character) {
      characterId = BigInt(match.character.id);
      characterName = match.character.name;
      entities.character = 'reused';
    }
  }

  const images = cleanImages(input.images);
  const downloads = cleanDownloads(input.downloads);
  const cfg=await getPublicConfig();
  const status = review ? 'PENDING' : clean(input.status) === 'PUBLISHED' ? (cfg.audit_article_enabled?'PENDING':'PUBLISHED') : 'DRAFT';
  const type = clean(input.type) || (images.length ? 'mixed' : 'mixed');

  const data = {
    title,
    summary: clean(input.summary) || null,
    content: typeof input.content === 'string' ? input.content : null,
    cover: clean(input.cover) || images[0] || null,
    status,
    type,
    isNsfw: input.isNsfw ?? (cfg.content_default_nsfw === true),
    coserId,
    workId,
    characterId,
    imageCount: images.length,
  };

  const relImages = images.map((url, index) => ({ url, sort: index }));
  const relDownloads = downloads.map((item) => ({
    type: item.type ?? 'other',
    url: item.url,
    password: item.password ?? null,
    extractionCode: item.extractionCode ?? null,
  }));

  const tagIds = await ensureTags(db, Array.isArray(input.tags) ? input.tags : []);

  let saved;

  if (existing) {
    // 更新时的三条「不让旧数据覆盖新数据」规则：
    //   1. 未开启人工审核时，已发布的不降级——旧批次重跑不该把线上文章打回草稿
    //   2. 空图集 / 空下载 / 空标签不覆盖已有内容（缺数据不等于要清空）
    //   3. createdAt 不动，文章在列表里的位置由首次发布决定
    const mergedStatus = cfg.audit_article_enabled ? data.status : existing.status === 'PUBLISHED' ? 'PUBLISHED' : data.status;
    const keepImages = relImages.length > 0;
    const keepDownloads = relDownloads.length > 0;
    const keepTags = tagIds.length > 0;
    saved = await db.article.update({
      where: { id: existing.id, ...(review ? { status: 'PENDING' } : {}) },
      include: { coser: articleIndexabilitySelect.coser },
      data: {
        ...data,
        status: mergedStatus,
        isNsfw:input.isNsfw??existing.isNsfw,
        imageCount: keepImages ? relImages.length : existing.imageCount,
        ...(keepImages ? { images: { deleteMany: {}, create: relImages } } : {}),
        ...(keepDownloads ? { downloads: { deleteMany: {}, create: relDownloads } } : {}),
        ...(keepTags ? { tags: { deleteMany: {}, create: tagIds.map((tagId) => ({ tagId })) } } : {}),
      },
    });
  } else {
    saved = await db.article.create({
      include: { coser: articleIndexabilitySelect.coser },
      data: {
        ...data,
        images: { create: relImages },
        downloads: { create: relDownloads },
        tags: { create: tagIds.map((tagId) => ({ tagId })) },
      },
    });
  }

  // 发布后才入审核队列；入队本身失败不影响发布
  await cacheDel(cacheKey.article(Number(saved.id)));
  await cacheInvalidate('article:');
  if (saved.status === 'PUBLISHED') {
    const job = await enqueueArticleModeration(saved.id);
    if (job.skipped) await autoFillCoserImages(db, saved.coserId);
  }
  if (cfg.seo_indexnow_enabled && (isPublicArticle(existing) || isPublicArticle(saved))) {
    void submitIndexNowArticle(saved.id);
  }

  return {
    ok: true,
    id: Number(saved.id),
    url: `/article/${saved.id}`,
    created: !existing,
    status: saved.status,
    coserName,
    coserFallback,
    workName,
    characterName,
    entities,
  };
}
