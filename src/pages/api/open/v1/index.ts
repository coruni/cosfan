import type { APIContext } from 'astro';
import { OPEN_API_VERSION, apiJson, guardOpenApi } from '@/lib/open-api/http';

export const prerender = false;

/**
 * 对外查询接口索引：GET /api/open/v1
 * 返回版本与可用端点，供外部采集器探测。同样需要 API Key。
 */
export async function GET(context: APIContext): Promise<Response> {
  const denied = await guardOpenApi(context);
  if (denied) return denied;

  return apiJson({
    ok: true,
    name: 'CosFan Open API',
    version: OPEN_API_VERSION,
    auth: 'Authorization: Bearer <key> 或 X-API-Key: <key>',
    endpoints: [
      { method: 'GET', path: '/api/open/v1/cosers', description: 'Coser 列表（分页 / 关键词）' },
      { method: 'GET', path: '/api/open/v1/cosers/{id}', description: 'Coser 详情（含关联作品与角色）' },
      { method: 'GET', path: '/api/open/v1/works', description: '作品列表（分页 / 关键词）' },
      { method: 'GET', path: '/api/open/v1/works/{id}', description: '作品详情（含角色与 Coser）' },
      { method: 'GET', path: '/api/open/v1/characters', description: '角色列表（分页 / 关键词 / 作品）' },
      { method: 'GET', path: '/api/open/v1/characters/{id}', description: '角色详情（含作品与 Coser）' },
      { method: 'GET', path: '/api/open/v1/articles', description: '文章列表（分页 / 多维筛选，含图集与下载）' },
      { method: 'GET', path: '/api/open/v1/articles/{id}', description: '文章详情（全部字段）' },
    ],
  });
}
