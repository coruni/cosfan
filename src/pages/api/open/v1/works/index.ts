import type { APIContext } from 'astro';
import { apiJson, guardOpenApi } from '@/lib/open-api/http';
import { parsePaging, parseSortBy, parseSortOrder } from '@/lib/open-api/params';
import { WORK_SORTS, listWorks } from '@/lib/open-api/queries';

export const prerender = false;

/**
 * 作品列表：GET /api/open/v1/works
 * 参数：q、page、limit、sortBy、sortOrder
 */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const sp = context.url.searchParams;
  const result = await listWorks({
    q: (sp.get('q') ?? '').trim() || undefined,
    ...parsePaging(sp),
    sortBy: parseSortBy(sp.get('sortBy'), WORK_SORTS, 'sort'),
    sortOrder: parseSortOrder(sp.get('sortOrder'), 'asc'),
  });
  return apiJson({ ok: true, ...result });
}
