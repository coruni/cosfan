import type { APIContext } from 'astro';
import { apiError, apiJson, guardOpenApi } from '@/lib/open-api/http';
import { parseId } from '@/lib/open-api/params';
import { getCharacterDetail } from '@/lib/open-api/queries';

export const prerender = false;

/** 角色详情：GET /api/open/v1/characters/{id}（含作品与关联 Coser） */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const id = parseId(context.params.id);
  if (!id) return apiError(400, 'invalid_id', 'id 必须是正整数');
  const data = await getCharacterDetail(id);
  if (!data) return apiError(404, 'not_found', '角色不存在');
  return apiJson({ ok: true, data });
}
