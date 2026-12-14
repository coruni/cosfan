import type { APIContext } from 'astro';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const prerender = false;

const ROOT = path.resolve(process.cwd(), 'uploads');

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function resolveInside(rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel || '');
  } catch {
    return null;
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const abs = path.resolve(ROOT, normalized);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  return abs;
}

async function serve(context: APIContext, includeBody: boolean): Promise<Response> {
  const rel = context.params.path ?? '';
  const abs = resolveInside(Array.isArray(rel) ? rel.join('/') : rel);
  if (!abs) return new Response('Not found', { status: 404 });

  try {
    const info = await stat(abs);
    if (!info.isFile()) return new Response('Not found', { status: 404 });
    const ext = path.extname(abs).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Content-Length': String(info.size),
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    };
    const body = includeBody ? new Uint8Array(await readFile(abs)) : null;
    return new Response(body, { status: 200, headers });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

/** 本地存储模式（或 S3 全部满时回退本地）的图片读取。 */
export async function GET(context: APIContext): Promise<Response> {
  return serve(context, true);
}

export async function HEAD(context: APIContext): Promise<Response> {
  return serve(context, false);
}
