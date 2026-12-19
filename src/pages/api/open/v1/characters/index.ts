import type { APIContext } from 'astro';
import { apiError, apiJson, guardOpenApi } from '@/lib/open-api/http';
import { optionalInt, parsePaging, parseSortBy, parseSortOrder } from '@/lib/open-api/params';
import { CHARACTER_SORTS, listCharacters } from '@/lib/open-api/queries';

export const prerender = false;

const isBad = (value: number | undefined): boolean => value !== undefined && Number.isNaN(value);

/**
 * 角色列表：GET /api/open/v1/characters
 * 参数：q、workId、page、limit、sortBy、sortOrder
 */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const sp = context.url.searchParams;
  const workId = optionalInt(sp.get('workId'));
  if (isBad(workId)) return apiError(400, 'invalid_param', 'workId 必须是正整数');

  const result = await listCharacters({
    q: (sp.get('q') ?? '').trim() || undefined,
    workId,
    ...parsePaging(sp),
    sortBy: parseSortBy(sp.get('sortBy'), CHARACTER_SORTS, 'sort'),
    sortOrder: parseSortOrder(sp.get('sortOrder'), 'asc'),
  });
  return apiJson({ ok: true, ...result });
}
