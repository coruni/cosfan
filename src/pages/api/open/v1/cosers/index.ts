import type { APIContext } from 'astro';
import { apiJson, guardOpenApi } from '@/lib/open-api/http';
import { parsePaging, parseSortBy, parseSortOrder } from '@/lib/open-api/params';
import { COSER_SORTS, listCosers } from '@/lib/open-api/queries';

export const prerender = false;

/**
 * Coser 列表：GET /api/open/v1/cosers
 * 参数：q、page、limit、sortBy、sortOrder
 */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const sp = context.url.searchParams;
  const result = await listCosers({
    q: (sp.get('q') ?? '').trim() || undefined,
    ...parsePaging(sp),
    sortBy: parseSortBy(sp.get('sortBy'), COSER_SORTS, 'sort'),
    sortOrder: parseSortOrder(sp.get('sortOrder'), 'asc'),
  });
  return apiJson({ ok: true, ...result });
}
