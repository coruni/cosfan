import { articleSearch, characterSearch, workSearch } from '../db/search';
/**
 * 对外查询接口的数据层。
 *
 * 与页面侧 endpoints.ts 的区别：
 * - 不依赖登录态与站点 NSFW 可见性策略（密钥鉴权，返回全部已发布内容）；
 * - 不缓存、不替换烘焙图，原样返回数据库中的图片 / 下载地址；
 * - 只暴露已发布内容：文章 status=PUBLISHED，Coser（分类）status=ENABLED；
 * - 计数类字段（articleCount）一律只统计已发布文章。
 */
import { getDb, type Db } from '../db/client';
import { isArticleNsfw, NSFW_ARTICLE, SFW_ARTICLE } from '../article-visibility';
import { pageMeta, type PageMeta } from './http';

type Row = Record<string, any>;

export const COSER_SORTS = ['sort', 'id', 'name', 'createdAt', 'updatedAt', 'articleCount'] as const;
export const WORK_SORTS = ['sort', 'id', 'name', 'createdAt', 'updatedAt', 'articleCount', 'characterCount'] as const;
export const CHARACTER_SORTS = ['sort', 'id', 'name', 'createdAt', 'articleCount'] as const;
export const ARTICLE_SORTS = ['createdAt', 'updatedAt', 'id', 'views', 'likes', 'favoriteCount'] as const;

export type CoserSort = (typeof COSER_SORTS)[number];
export type WorkSort = (typeof WORK_SORTS)[number];
export type CharacterSort = (typeof CHARACTER_SORTS)[number];
export type ArticleSort = (typeof ARTICLE_SORTS)[number];
export type SortDir = 'asc' | 'desc';

// ---------------------------------------------------------------- 序列化

const num = (value: unknown): number => {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const iso = (value: unknown): string | null => {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const money = (value: unknown): number => {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

const nullableId = (value: unknown): number | null =>
  value === null || value === undefined ? null : num(value);

function mapCoserRef(row: Row | null | undefined) {
  if (!row) return null;
  return {
    id: num(row.id),
    name: String(row.name ?? ''),
    slug: row.slug ?? null,
    description: row.description ?? null,
    avatar: row.avatar ?? null,
    cover: row.cover ?? null,
    background: row.background ?? null,
  };
}

function mapCoser(row: Row) {
  const count = row._count?.articles ?? row.articleCount ?? 0;
  return {
    id: num(row.id),
    name: String(row.name ?? ''),
    slug: row.slug ?? null,
    description: row.description ?? null,
    avatar: row.avatar ?? null,
    cover: row.cover ?? null,
    background: row.background ?? null,
    sort: num(row.sort),
    status: row.status ?? null,
    articleCount: num(count),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapWorkRef(row: Row | null | undefined) {
  if (!row) return null;
  return { id: num(row.id), name: String(row.name ?? '') };
}

function mapCharacterRef(row: Row | null | undefined) {
  if (!row) return null;
  return { id: num(row.id), name: String(row.name ?? '') };
}

function mapWork(row: Row) {
  return {
    id: num(row.id),
    name: String(row.name ?? ''),
    description: row.description ?? null,
    cover: row.cover ?? null,
    avatar: row.avatar ?? null,
    background: row.background ?? null,
    sort: num(row.sort),
    status: row.status ?? null,
    articleCount: num(row._count?.articles ?? row.articleCount),
    characterCount: num(row._count?.characters ?? (Array.isArray(row.characters) ? row.characters.length : row.characterCount)),
    characters: Array.isArray(row.characters)
      ? row.characters.map((item: Row) => ({
          id: num(item.id),
          name: String(item.name ?? ''),
          avatar: item.avatar ?? null,
        }))
      : [],
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

function mapCharacter(row: Row) {
  return {
    id: num(row.id),
    name: String(row.name ?? ''),
    description: row.description ?? null,
    avatar: row.avatar ?? null,
    background: row.background ?? null,
    sort: num(row.sort),
    workId: nullableId(row.workId),
    work: mapWorkRef(row.work),
    articleCount: num(row._count?.articles ?? row.articleCount),
    createdAt: iso(row.createdAt),
  };
}

const ARTICLE_INCLUDE = {
  author: { select: { id: true, username: true, nickname: true, avatar: true } },
  coser: true,
  work: { select: { id: true, name: true } },
  character: { select: { id: true, name: true } },
  images: { orderBy: { sort: 'asc' } },
  downloads: { orderBy: { id: 'asc' } },
  tags: { select: { tag: { select: { name: true } } } },
} as const;

function mapArticle(row: Row) {
  const images: Row[] = Array.isArray(row.images) ? row.images : [];
  const downloads: Row[] = Array.isArray(row.downloads) ? row.downloads : [];
  const tags: string[] = Array.isArray(row.tags)
    ? row.tags.map((item: Row) => String(item?.tag?.name ?? '')).filter(Boolean)
    : [];
  const urls = images.map((item) => String(item.url ?? '')).filter(Boolean);
  const cover = String(row.cover ?? '').trim() || urls[0] || null;

  return {
    id: num(row.id),
    title: String(row.title ?? ''),
    summary: row.summary ?? null,
    content: row.content ?? null,
    cover,
    sort: num(row.sort),
    status: row.status ?? null,
    type: row.type ?? null,
    isNsfw: isArticleNsfw(row),
    requireLogin: Boolean(row.requireLogin),
    requireFollow: Boolean(row.requireFollow),
    requirePayment: Boolean(row.requirePayment),
    requireMembership: Boolean(row.requireMembership),
    listRequireLogin: Boolean(row.listRequireLogin),
    viewPrice: money(row.viewPrice),
    views: num(row.views),
    likes: num(row.likes),
    favoriteCount: num(row.favoriteCount),
    commentCount: num(row.commentCount),
    imageCount: urls.length,
    downloadCount: downloads.length,
    authorId: nullableId(row.authorId),
    coserId: nullableId(row.coserId),
    workId: nullableId(row.workId),
    characterId: nullableId(row.characterId),
    author: row.author
      ? {
          id: num(row.author.id),
          username: row.author.username ?? null,
          nickname: row.author.nickname ?? null,
          avatar: row.author.avatar ?? null,
        }
      : null,
    coser: mapCoserRef(row.coser),
    work: mapWorkRef(row.work),
    character: mapCharacterRef(row.character),
    images: urls,
    imageItems: images.map((item) => ({
      id: num(item.id),
      url: String(item.url ?? ''),
      width: item.width ?? null,
      height: item.height ?? null,
      sort: num(item.sort),
    })),
    downloads: downloads.map((item) => ({
      id: num(item.id),
      type: item.type ?? 'other',
      url: item.url ?? '',
      password: item.password ?? null,
      extractionCode: item.extractionCode ?? null,
    })),
    tags,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

// ---------------------------------------------------------------- Coser

export interface CoserListParams {
  q?: string;
  page: number;
  limit: number;
  sortBy: CoserSort;
  sortOrder: SortDir;
}

function coserOrderBy(sortBy: CoserSort, dir: SortDir): any {
  switch (sortBy) {
    case 'name':
      return [{ name: dir }, { id: 'asc' }];
    case 'articleCount':
      return [{ articles: { _count: dir } }, { sort: 'asc' }, { id: 'asc' }];
    case 'createdAt':
      return [{ createdAt: dir }, { id: 'asc' }];
    case 'updatedAt':
      return [{ updatedAt: dir }, { id: 'asc' }];
    case 'id':
      return [{ id: dir }];
    case 'sort':
    default:
      return [{ sort: dir }, { id: 'asc' }];
  }
}

export async function listCosers(params: CoserListParams): Promise<{ data: unknown[]; meta: PageMeta }> {
  const db = getDb();
  if (!db) return { data: [], meta: pageMeta(0, params.page, params.limit) };

  const where: Record<string, unknown> = { status: 'ENABLED' };
  if (params.q) where.name = { contains: params.q, mode: 'insensitive' };

  const [rows, total] = await Promise.all([
    db.category.findMany({
      where,
      include: { _count: { select: { articles: { where: { status: 'PUBLISHED' } } } } },
      orderBy: coserOrderBy(params.sortBy, params.sortOrder),
      skip: (params.page - 1) * params.limit,
      take: params.limit,
    }),
    db.category.count({ where }),
  ]);
  return { data: rows.map(mapCoser), meta: pageMeta(total, params.page, params.limit) };
}

export async function getCoserDetail(id: number): Promise<unknown | null> {
  const db = getDb();
  if (!db) return null;

  const row = await db.category.findUnique({
    where: { id: BigInt(id) },
    include: { _count: { select: { articles: { where: { status: 'PUBLISHED' } } } } },
  });
  if (!row || row.status !== 'ENABLED') return null;

  const articleWhere = { coserId: BigInt(id), status: 'PUBLISHED' };
  const [workRows, characterRows] = await Promise.all([
    db.article.findMany({
      where: { ...articleWhere, workId: { not: null } },
      select: { workId: true, work: { select: { id: true, name: true } } },
    }),
    db.article.findMany({
      where: { ...articleWhere, characterId: { not: null } },
      select: {
        characterId: true,
        character: {
          select: { id: true, name: true, workId: true, work: { select: { id: true, name: true } } },
        },
      },
    }),
  ]);

  const works = new Map<number, { id: number; name: string }>();
  for (const item of workRows) if (item.work) works.set(num(item.work.id), { id: num(item.work.id), name: item.work.name });
  const characters = new Map<number, { id: number; name: string; workId: number | null; workName: string | null }>();
  for (const item of characterRows) {
    if (!item.character) continue;
    const c = item.character;
    characters.set(num(c.id), {
      id: num(c.id),
      name: c.name,
      workId: nullableId(c.workId),
      workName: c.work?.name ?? null,
    });
  }

  return {
    ...mapCoser(row),
    works: [...works.values()],
    characters: [...characters.values()],
  };
}

// ---------------------------------------------------------------- 作品

export interface WorkListParams {
  q?: string;
  page: number;
  limit: number;
  sortBy: WorkSort;
  sortOrder: SortDir;
}

function workOrderBy(sortBy: WorkSort, dir: SortDir): any {
  switch (sortBy) {
    case 'name':
      return [{ name: dir }, { id: 'asc' }];
    case 'articleCount':
      return [{ articles: { _count: dir } }, { sort: 'asc' }, { id: 'asc' }];
    case 'characterCount':
      return [{ characters: { _count: dir } }, { sort: 'asc' }, { id: 'asc' }];
    case 'createdAt':
      return [{ createdAt: dir }, { id: 'asc' }];
    case 'updatedAt':
      return [{ updatedAt: dir }, { id: 'asc' }];
    case 'id':
      return [{ id: dir }];
    case 'sort':
    default:
      return [{ sort: dir }, { id: 'asc' }];
  }
}

export async function listWorks(params: WorkListParams): Promise<{ data: unknown[]; meta: PageMeta }> {
  const db = getDb();
  if (!db) return { data: [], meta: pageMeta(0, params.page, params.limit) };

  const where: Record<string, unknown> = {};
  if (params.q) Object.assign(where, workSearch(params.q));

  const [rows, total] = await Promise.all([
    db.work.findMany({
      where,
      include: {
        _count: {
          select: {
            articles: { where: { status: 'PUBLISHED' } },
            characters: true,
          },
        },
        characters: {
          select: { id: true, name: true, avatar: true },
          orderBy: { sort: 'asc' },
        },
      },
      orderBy: workOrderBy(params.sortBy, params.sortOrder),
      skip: (params.page - 1) * params.limit,
      take: params.limit,
    }),
    db.work.count({ where }),
  ]);
  return { data: rows.map(mapWork), meta: pageMeta(total, params.page, params.limit) };
}

export async function getWorkDetail(id: number): Promise<unknown | null> {
  const db = getDb();
  if (!db) return null;

  const workId = BigInt(id);
  const row = await db.work.findUnique({
    where: { id: workId },
    include: {
      _count: { select: { articles: { where: { status: 'PUBLISHED' } }, characters: true } },
      characters: {
        include: {
          work: { select: { id: true, name: true } },
          _count: { select: { articles: { where: { status: 'PUBLISHED' } } } },
        },
        orderBy: { sort: 'asc' },
      },
    },
  });
  if (!row) return null;

  const cosers = await cosersForArticles(db, { workId });

  return {
    ...mapWork(row),
    characters: row.characters.map(mapCharacter),
    cosers,
  };
}

// ---------------------------------------------------------------- 角色

export interface CharacterListParams {
  q?: string;
  workId?: number;
  page: number;
  limit: number;
  sortBy: CharacterSort;
  sortOrder: SortDir;
}

function characterOrderBy(sortBy: CharacterSort, dir: SortDir): any {
  switch (sortBy) {
    case 'name':
      return [{ name: dir }, { id: 'asc' }];
    case 'articleCount':
      return [{ articles: { _count: dir } }, { sort: 'asc' }, { id: 'asc' }];
    case 'createdAt':
      return [{ createdAt: dir }, { id: 'asc' }];
    case 'id':
      return [{ id: dir }];
    case 'sort':
    default:
      return [{ sort: dir }, { id: 'asc' }];
  }
}

export async function listCharacters(
  params: CharacterListParams,
): Promise<{ data: unknown[]; meta: PageMeta }> {
  const db = getDb();
  if (!db) return { data: [], meta: pageMeta(0, params.page, params.limit) };

  const where: Record<string, unknown> = {};
  if (params.q) Object.assign(where, characterSearch(params.q));
  if (params.workId) where.workId = BigInt(params.workId);

  const [rows, total] = await Promise.all([
    db.character.findMany({
      where,
      include: {
        work: { select: { id: true, name: true } },
        _count: { select: { articles: { where: { status: 'PUBLISHED' } } } },
      },
      orderBy: characterOrderBy(params.sortBy, params.sortOrder),
      skip: (params.page - 1) * params.limit,
      take: params.limit,
    }),
    db.character.count({ where }),
  ]);
  return { data: rows.map(mapCharacter), meta: pageMeta(total, params.page, params.limit) };
}

export async function getCharacterDetail(id: number): Promise<unknown | null> {
  const db = getDb();
  if (!db) return null;

  const row = await db.character.findUnique({
    where: { id: BigInt(id) },
    include: {
      work: { select: { id: true, name: true } },
      _count: { select: { articles: { where: { status: 'PUBLISHED' } } } },
    },
  });
  if (!row) return null;

  const cosers = await cosersForArticles(db, { characterId: BigInt(id) });
  return { ...mapCharacter(row), cosers };
}

// ---------------------------------------------------------------- 文章

export interface ArticleListParams {
  q?: string;
  title?: string;
  coserId?: number;
  workId?: number;
  characterId?: number;
  type?: string;
  tag?: string;
  nsfw?: '0' | '1';
  updatedAfter?: Date;
  page: number;
  limit: number;
  sortBy: ArticleSort;
  sortOrder: SortDir;
}

function articleWhere(params: ArticleListParams): Record<string, unknown> {
  const where: Record<string, unknown> = { status: 'PUBLISHED' };
  if (params.title) where.title = { contains: params.title, mode: 'insensitive' };
  if (params.coserId) where.coserId = BigInt(params.coserId);
  if (params.workId) where.workId = BigInt(params.workId);
  if (params.characterId) where.characterId = BigInt(params.characterId);
  if (params.type) where.type = params.type;
  const filters = [];
  if (!params.title && params.q) filters.push(articleSearch(params.q));
  if (params.nsfw === '0') filters.push(SFW_ARTICLE);
  else if (params.nsfw === '1') filters.push(NSFW_ARTICLE);
  if (filters.length) where.AND = filters;
  if (params.tag) {
    where.tags = { some: { tag: { name: { equals: params.tag, mode: 'insensitive' } } } };
  }
  if (params.updatedAfter) where.updatedAt = { gt: params.updatedAfter };
  return where;
}

function articleOrderBy(sortBy: ArticleSort, dir: SortDir): any {
  switch (sortBy) {
    case 'updatedAt':
      return [{ updatedAt: dir }, { id: dir }];
    case 'views':
      return [{ views: dir }, { id: dir }];
    case 'likes':
      return [{ likes: dir }, { id: dir }];
    case 'favoriteCount':
      return [{ favoriteCount: dir }, { id: dir }];
    case 'id':
      return [{ id: dir }];
    case 'createdAt':
    default:
      return [{ createdAt: dir }, { id: dir }];
  }
}

export async function listArticles(
  params: ArticleListParams,
): Promise<{ data: unknown[]; meta: PageMeta }> {
  const db = getDb();
  if (!db) return { data: [], meta: pageMeta(0, params.page, params.limit) };

  const where = articleWhere(params);
  const [rows, total] = await Promise.all([
    db.article.findMany({
      where,
      include: ARTICLE_INCLUDE,
      orderBy: articleOrderBy(params.sortBy, params.sortOrder),
      skip: (params.page - 1) * params.limit,
      take: params.limit,
    }),
    db.article.count({ where }),
  ]);
  return { data: rows.map(mapArticle), meta: pageMeta(total, params.page, params.limit) };
}

export async function getArticleDetail(id: number): Promise<unknown | null> {
  const db = getDb();
  if (!db) return null;

  const row = await db.article.findUnique({
    where: { id: BigInt(id) },
    include: ARTICLE_INCLUDE,
  });
  if (!row || row.status !== 'PUBLISHED') return null;
  return mapArticle(row);
}

// ---------------------------------------------------------------- 关联聚合

/** 某作品 / 角色下已发布文章关联的 Coser 列表（含各自在本范围内的已发布文章数）。 */
async function cosersForArticles(
  db: Db,
  filter: { workId?: bigint; characterId?: bigint },
): Promise<Array<{ id: number; name: string; avatar: string | null; cover: string | null; articleCount: number }>> {
  const rows = await db.category.findMany({
    where: { articles: { some: { ...filter, status: 'PUBLISHED' } } },
    select: {
      id: true,
      name: true,
      avatar: true,
      cover: true,
      _count: { select: { articles: { where: { ...filter, status: 'PUBLISHED' } } } },
    },
  });
  return rows
    .map((row) => ({
      id: num(row.id),
      name: String(row.name ?? ''),
      avatar: row.avatar ?? null,
      cover: row.cover ?? null,
      articleCount: num(row._count.articles),
    }))
    .sort((a, b) => b.articleCount - a.articleCount || a.name.localeCompare(b.name));
}
