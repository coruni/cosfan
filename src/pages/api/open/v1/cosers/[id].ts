import type { APIContext } from 'astro';
import { apiError, apiJson, guardOpenApi } from '@/lib/open-api/http';
import { parseId } from '@/lib/open-api/params';
import { getCoserDetail } from '@/lib/open-api/queries';

export const prerender = false;

/** Coser 详情：GET /api/open/v1/cosers/{id}（含关联作品与角色） */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const id = parseId(context.params.id);
  if (!id) return apiError(400, 'invalid_id', 'id 必须是正整数');
  const data = await getCoserDetail(id);
  if (!data) return apiError(404, 'not_found', 'Coser 不存在或未启用');
  return apiJson({ ok: true, data });
}
