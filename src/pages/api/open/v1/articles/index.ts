import type { APIContext } from 'astro';
import { apiError, apiJson, guardOpenApi } from '@/lib/open-api/http';
import {
  optionalInt,
  parseDateParam,
  parsePaging,
  parseSortBy,
  parseSortOrder,
} from '@/lib/open-api/params';
import { ARTICLE_SORTS, listArticles } from '@/lib/open-api/queries';

export const prerender = false;

const isBad = (value: number | undefined): boolean => value !== undefined && Number.isNaN(value);

function parseNsfw(raw: string): '0' | '1' | undefined | 'invalid' {
  const value = raw.trim().toLowerCase();
  if (!value || value === 'all') return undefined;
  if (['0', 'false', 'no', 'sfw'].includes(value)) return '0';
  if (['1', 'true', 'yes', 'nsfw'].includes(value)) return '1';
  return 'invalid';
}

/**
 * 文章列表：GET /api/open/v1/articles
 * 参数：
 *   q               标题、简介、Coser、作品、角色、别名或标签
 *   title           限标题关键词，优先于 q
 *   coserId / workId / characterId  关联实体筛选
 *   type            文章类型
 *   tag             标签名（忽略大小写）
 *   nsfw            0 仅 SFW / 1 仅 NSFW / all（默认全部）
 *   updatedAfter    仅返回该时间之后更新的文章（ISO 时间，增量同步用）
 *   page / limit / sortBy / sortOrder
 * 仅返回已发布（PUBLISHED）文章，每项字段与详情一致（含正文、图集、下载、标签）。
 */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const sp = context.url.searchParams;
  const coserId = optionalInt(sp.get('coserId'));
  const workId = optionalInt(sp.get('workId'));
  const characterId = optionalInt(sp.get('characterId'));
  if (isBad(coserId) || isBad(workId) || isBad(characterId)) {
    return apiError(400, 'invalid_param', 'coserId / workId / characterId 必须是正整数');
  }
  const nsfw = parseNsfw(sp.get('nsfw') ?? '');
  if (nsfw === 'invalid') return apiError(400, 'invalid_param', 'nsfw 只能是 0 / 1 / all');
  const updatedAfter = parseDateParam(sp.get('updatedAfter'));
  if (updatedAfter === 'invalid') {
    return apiError(400, 'invalid_param', 'updatedAfter 必须是有效的日期时间（ISO 8601）');
  }

  const result = await listArticles({
    q: (sp.get('q') ?? '').trim() || undefined,
    title: (sp.get('title') ?? '').trim() || undefined,
    coserId,
    workId,
    characterId,
    type: (sp.get('type') ?? '').trim() || undefined,
    tag: (sp.get('tag') ?? '').trim() || undefined,
    nsfw,
    updatedAfter: updatedAfter ?? undefined,
    ...parsePaging(sp),
    sortBy: parseSortBy(sp.get('sortBy'), ARTICLE_SORTS, 'createdAt'),
    sortOrder: parseSortOrder(sp.get('sortOrder'), 'desc'),
  });
  return apiJson({ ok: true, ...result });
}
