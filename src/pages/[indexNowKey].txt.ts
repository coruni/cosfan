import type { APIRoute } from 'astro';
import { isIndexNowKey, loadIndexNowKey } from '@/lib/indexnow';

export const GET: APIRoute = async ({ params }) => {
  const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
  const requested = params.indexNowKey;
  if (!requested || !isIndexNowKey(requested)) return new Response(null, { status: 404, headers });

  const key = await loadIndexNowKey();
  if (requested !== key) return new Response(null, { status: 404, headers });

  return new Response(key, {
    headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
