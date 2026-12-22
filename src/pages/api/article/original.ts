import type { APIContext } from 'astro';
import { getArticle } from '@/lib/api/endpoints';
import { readBody } from '@/lib/api/handler';
import { getSession } from '@/lib/auth/context';
import { getDb } from '@/lib/db/client';

export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated) return new Response(null, { status: 401 });

  const body = await readBody(context);
  const articleId = Number(body.articleId);
  const imageId = String(body.imageId ?? '');
  if (!Number.isSafeInteger(articleId) || articleId < 1 || !/^[1-9]\d{0,18}$/.test(imageId)) {
    return new Response(null, { status: 400 });
  }

  // Recheck the current gallery in case the article or its permissions changed.
  const article = await getArticle(articleId, session.auth);
  if (!article?.blurredImageIds?.includes(imageId)) return new Response(null, { status: 404 });

  const image = await getDb()?.articleImage.findFirst({
    where: { id: BigInt(imageId), articleId: BigInt(articleId), article: { status: 'PUBLISHED' } },
    select: { url: true },
  });
  if (!image) return new Response(null, { status: 404 });
  return Response.json({ url: image.url }, { headers: { 'Cache-Control': 'private, no-store' } });
}
