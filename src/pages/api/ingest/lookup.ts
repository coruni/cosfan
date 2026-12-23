import { workSearch, characterSearch } from '@/lib/db/search';
import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { isIngestAuthorized } from '@/lib/ingest/auth';

export const prerender = false;

/**
 * 采集工具的站点资料查询：GET /api/ingest/lookup?q=关键词
 *
 * 鉴权与入库端点一致（Bearer / X-API-Key / X-Ingest-Token，fail-closed）。
 * 返回现有的 Coser / 作品 / 角色，供工具侧下拉建议与去重填写。
 */
export async function GET(context: APIContext): Promise<Response> {
  if (!(await isIngestAuthorized(context.request))) {
    return json({ ok: false, message: '未授权' }, 401);
  }

  const db = getDb();
  if (!db) return json({ ok: false, message: '数据库不可用' }, 503);

  const keyword = (context.url.searchParams.get('q') ?? '').trim();
  const filter = keyword ? { contains: keyword, mode: 'insensitive' as const } : undefined;

  const [cosers, works, characters] = await Promise.all([
    db.category.findMany({
      where: { status: 'ENABLED', ...(filter ? { name: filter } : {}) },
      select: {
        id: true,
        name: true,
        description: true,
        avatar: true,
        background: true,
        cover: true,
      },
      orderBy: { name: 'asc' },
      take: keyword ? 100 : 500,
    }),
    db.work.findMany({
      where: keyword ? workSearch(keyword) : {},
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
      take: keyword ? 100 : 500,
    }),
    db.character.findMany({
      where: keyword ? characterSearch(keyword) : {},
      select: {
        id: true,
        name: true,
        description: true,
        avatar: true,
        background: true,
        work: { select: { id: true, name: true } },
      },
      orderBy: { name: 'asc' },
      take: keyword ? 200 : 1000,
    }),
  ]);

  return json({
    ok: true,
    cosers: cosers.map((row) => ({
      id: Number(row.id),
      name: row.name,
      description: row.description,
      avatar: row.avatar,
      background: row.background,
      cover: row.cover,
    })),
    works: works.map((row) => ({ id: Number(row.id), name: row.name })),
    characters: characters.map((row) => ({
      id: Number(row.id),
      name: row.name,
      description: row.description,
      avatar: row.avatar,
      background: row.background,
      workId: row.work ? Number(row.work.id) : null,
      workName: row.work?.name ?? null,
    })),
  });
}
