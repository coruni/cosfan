import type { APIContext } from 'astro';
import { apiError, apiJson, guardOpenApi } from '@/lib/open-api/http';
import { parseId } from '@/lib/open-api/params';
import { getWorkDetail } from '@/lib/open-api/queries';

export const prerender = false;

/** 作品详情：GET /api/open/v1/works/{id}（含角色与关联 Coser） */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const id = parseId(context.params.id);
  if (!id) return apiError(400, 'invalid_id', 'id 必须是正整数');
  const data = await getWorkDetail(id);
  if (!data) return apiError(404, 'not_found', '作品不存在');
  return apiJson({ ok: true, data });
}
