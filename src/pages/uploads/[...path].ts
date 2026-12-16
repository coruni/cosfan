import type { APIContext } from 'astro';
import { serveUpload } from '@/lib/media/thumb-server';

export const prerender = false;

async function handle(context: APIContext, includeBody: boolean): Promise<Response> {
  const raw = context.params.path ?? '';
  const rel = Array.isArray(raw) ? raw.join('/') : raw;
  const response = await serveUpload(context, rel, {
    width: context.url.searchParams.get('w'),
    includeBody,
  });
  return response ?? new Response('Not found', { status: 404 });
}

/** 本地存储模式（或 S3 全部满时回退本地）的图片读取。 */
export async function GET(context: APIContext): Promise<Response> {
  return handle(context, true);
}

export async function HEAD(context: APIContext): Promise<Response> {
  return handle(context, false);
}
