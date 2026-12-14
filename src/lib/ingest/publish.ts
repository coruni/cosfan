import { getDb } from '../db/client';
import { clean, ensureCategory, ensureCharacter, ensureWork, type Db } from '../db/entities';
import { enqueueArticleModeration } from '../moderation';

/**
 * 采集工具入库。
 *
 * 核心约定：**已经存在的分类 / 作品 / 角色一律复用，不重复创建**。
 * 站点里的「coser」页面查的就是 categories 表（getCoser → category），
 * 所以 coser 与分类是同一个实体，重复入库只会把同一张表挤出一堆同名行。
 * 文章同样按「标题 + 分类」判重，重复提交是更新而不是再建一篇。
 */

export interface IngestDownload {
  type?: string;
  url: string;
  password?: string;
  extractionCode?: string;
}

export interface IngestArticleInput {
  title?: string;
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

  const title = clean(input.title);
  if (!title) return { ok: false, message: '标题不能为空' };

  const entities: Record<string, 'created' | 'reused'> = {};

  const coserName = clean(input.coser).slice(0, 80);
  const workName = clean(input.work).slice(0, 120);
  const characterName = clean(input.character).slice(0, 120);

  let coserId: bigint | null = null;
  let workId: bigint | null = null;
  let characterId: bigint | null = null;

  if (coserName) {
    const result = await ensureCategory(db, coserName, {
      description: input.coserDescription,
      avatar: input.coserAvatar,
      background: input.coserBackground,
      cover: input.coserCover,
    });
    coserId = result.row.id;
    entities.coser = result.state;
  }

  if (workName) {
    const result = await ensureWork(db, workName);
    workId = result.row.id;
    entities.work = result.state;
  }

  if (characterName) {
    const result = await ensureCharacter(db, characterName, workId, {
      description: input.characterDescription,
      avatar: input.characterAvatar,
      background: input.characterBackground,
    });
    characterId = result.row.id;
    entities.character = result.state;
  }

  const images = cleanImages(input.images);
  const downloads = cleanDownloads(input.downloads);
  const status = clean(input.status) === 'PUBLISHED' ? 'PUBLISHED' : 'DRAFT';
  const type = clean(input.type) || (images.length ? 'mixed' : 'mixed');

  const data = {
    title,
    summary: clean(input.summary) || null,
    content: typeof input.content === 'string' ? input.content : null,
    cover: clean(input.cover) || images[0] || null,
    status,
    type,
    isNsfw: Boolean(input.isNsfw),
    coserId,
    workId,
    characterId,
    imageCount: images.length,
  };

  const existing = await db.article.findFirst({
    where: {
      title: { equals: title, mode: 'insensitive' },
      ...(coserId ? { coserId } : {}),
    },
    orderBy: { id: 'asc' },
  });

  const relImages = images.map((url, index) => ({ url, sort: index }));
  const relDownloads = downloads.map((item) => ({
    type: item.type ?? 'other',
    url: item.url,
    password: item.password ?? null,
    extractionCode: item.extractionCode ?? null,
  }));

  const tagIds = await ensureTags(db, Array.isArray(input.tags) ? input.tags : []);

  let articleId: bigint;
  let created: boolean;

  if (existing) {
    const row = await db.article.update({
      where: { id: existing.id },
      data: {
        ...data,
        images: { deleteMany: {}, create: relImages },
        downloads: { deleteMany: {}, create: relDownloads },
        tags: { deleteMany: {}, create: tagIds.map((tagId) => ({ tagId })) },
      },
    });
    articleId = row.id;
    created = false;
  } else {
    const row = await db.article.create({
      data: {
        ...data,
        images: { create: relImages },
        downloads: { create: relDownloads },
        tags: { create: tagIds.map((tagId) => ({ tagId })) },
      },
    });
    articleId = row.id;
    created = true;
  }

  // 发布后才入审核队列；入队本身失败不影响发布
  if (status === 'PUBLISHED') {
    void enqueueArticleModeration(Number(articleId)).catch(() => {});
  }

  return {
    ok: true,
    id: Number(articleId),
    url: `/article/${articleId}`,
    created,
    entities,
  };
}
