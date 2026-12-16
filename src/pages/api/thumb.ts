import type { APIContext } from 'astro';
import { serveUpload } from '@/lib/media/thumb-server';

export const prerender = false;

/**
 * 缩略图入口：GET /api/thumb?src=/uploads/2026/12/xxx.png&w=480
 *
 * 单独走 /api 而不是给 /uploads/... 加 ?w=：
 * 开发模式（Vite）会直接静态命中 /uploads 下的原图，路由里的缩略图逻辑不会执行。
 * 这里只接受站内 /uploads/* 路径，避免被当成任意 URL 代理。
 */
async function handle(context: APIContext, includeBody: boolean): Promise<Response> {
  const src = context.url.searchParams.get('src') ?? '';
  if (!src.startsWith('/uploads/')) {
    return new Response('Not found', { status: 404 });
  }
  const response = await serveUpload(context, src, {
    width: context.url.searchParams.get('w'),
    includeBody,
  });
  return response ?? new Response('Not found', { status: 404 });
}

export async function GET(context: APIContext): Promise<Response> {
  return handle(context, true);
}

export async function HEAD(context: APIContext): Promise<Response> {
  return handle(context, false);
}
