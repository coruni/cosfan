import type { APIContext } from 'astro';
import { getDb } from '../db/client';
import { isOpenApiAuthorized } from './auth';

export const OPEN_API_VERSION = 'v1';

/** 对外接口响应头：禁止中间缓存与搜索引擎收录。 */
const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive, noimageindex',
};

export function apiJson(
  payload: Record<string, unknown>,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...BASE_HEADERS, ...headers },
  });
}

export function apiError(
  status: number,
  error: string,
  message: string,
  headers?: Record<string, string>,
): Response {
  return apiJson({ ok: false, error, message }, status, headers);
}

export interface PageMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export function pageMeta(total: number, page: number, limit: number): PageMeta {
  return { total, page, limit, totalPages: Math.max(1, Math.ceil(total / Math.max(limit, 1))) };
}

/**
 * 所有 /api/open/v1/* 的统一前置检查：密钥校验 + 数据库可用性。
 * 通过返回 null，调用方继续处理；失败直接返回可响应的 Response。
 */
export async function guardOpenApi(context: APIContext): Promise<Response | null> {
  if (!(await isOpenApiAuthorized(context.request))) {
    return apiError(
      401,
      'unauthorized',
      '缺少或无效的 API Key（使用 Authorization: Bearer <key> 或 X-API-Key 请求头）',
      { 'WWW-Authenticate': 'Bearer' },
    );
  }
  if (!getDb()) return apiError(503, 'db_unavailable', '数据库不可用');
  return null;
}
