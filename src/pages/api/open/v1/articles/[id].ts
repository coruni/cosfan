import type { APIContext } from 'astro';
import { apiError, apiJson, guardOpenApi } from '@/lib/open-api/http';
import { parseId } from '@/lib/open-api/params';
import { getArticleDetail } from '@/lib/open-api/queries';

export const prerender = false;

/** 文章详情：GET /api/open/v1/articles/{id}（全部字段，含正文、图集、下载、标签） */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  const id = parseId(context.params.id);
  if (!id) return apiError(400, 'invalid_id', 'id 必须是正整数');
  const data = await getArticleDetail(id);
  if (!data) return apiError(404, 'not_found', '文章不存在或未发布');
  return apiJson({ ok: true, data });
}
