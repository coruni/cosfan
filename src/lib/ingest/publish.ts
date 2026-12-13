import { randomBytes } from 'node:crypto';
import { getDb } from '../db/client';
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
  /** 作品（番剧）名 */
  work?: string;
  /** 角色名，挂在 work 下 */
  character?: string;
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

type Db = NonNullable<ReturnType<typeof getDb>>;

/** 生成尽量可读、且保证唯一的 slug；中文名直接用短随机串 */
function slugOf(name: string): string {
  const ascii = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 2) return ascii.slice(0, 60);
  return `c${randomBytes(4).toString('hex')}`;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

/** 分类（= coser）：先按名字找，找不到才建 */
async function ensureCategory(db: Db, name: string) {
  const existing = await db.category.findFirst({
    where: { name: { equals: name, mode: 'insensitive' } },
    orderBy: { id: 'asc' },
  });
  if (existing) return { row: existing, state: 'reused' as const };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const slug = attempt === 0 ? slugOf(name) : `c${randomBytes(4).toString('hex')}`;
    try {
      const row = await db.category.create({
        data: { name, slug, status: 'ENABLED' },
      });
      return { row, state: 'created' as const };
    } catch (error) {
      // slug 撞车：换一个再来，第三次仍失败就交给上层
      if (attempt === 2) throw error;
    }
  }
  throw new Error('分类创建失败');
}

/** 作品：无唯一索引，只能按名字比对 */
async function ensureWork(db: Db, name: string) {
  const existing = await db.work.findFirst({
    where: { name: { equals: name, mode: 'insensitive' } },
    orderBy: { id: 'asc' },
  });
  if (existing) return { row: existing, state: 'reused' as const };

  const row = await db.work.create({ data: { name, status: 'ENABLED' } });
  return { row, state: 'created' as const };
}

/** 角色：同名且同作品才算同一个 */
async function ensureCharacter(db: Db, name: string, workId: bigint | null) {
  const existing = await db.character.findFirst({
    where: {
      name: { equals: name, mode: 'insensitive' },
      ...(workId ? { workId } : {}),
    },
    orderBy: { id: 'asc' },
  });
  if (existing) return { row: existing, state: 'reused' as const };

  const row = await db.character.create({
    data: { name, ...(workId ? { workId } : {}) },
  });
  return { row, state: 'created' as const };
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

  let categoryId: bigint | null = null;
  let workId: bigint | null = null;
  let characterId: bigint | null = null;

  if (coserName) {
    const result = await ensureCategory(db, coserName);
    categoryId = result.row.id;
    entities.coser = result.state;
  }

  if (workName) {
    const result = await ensureWork(db, workName);
    workId = result.row.id;
    entities.work = result.state;
  }

  if (characterName) {
    const result = await ensureCharacter(db, characterName, workId);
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
    categoryId,
    workId,
    characterId,
    imageCount: images.length,
  };

  const existing = await db.article.findFirst({
    where: {
      title: { equals: title, mode: 'insensitive' },
      ...(categoryId ? { categoryId } : {}),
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
