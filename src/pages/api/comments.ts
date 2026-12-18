import type { APIContext } from 'astro';
import { json, localeOf, readBody, requireAuth } from '@/lib/api/handler';
import { commentCreateSchema } from '@/lib/validation/forms';
import { createComment, getCommentCount } from '@/lib/api/endpoints';
import { createTranslator } from '@/lib/i18n';
import { cacheDel } from '@/lib/cache';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const { session, response } = await requireAuth(context);
  if (response) return response;

  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const parsed = commentCreateSchema.safeParse(body);

  if (!parsed.success) {
    return json({ ok: false, message: t('component.articleComments.commentEmpty') }, 422);
  }

  const ok = await createComment(parsed.data, session.auth);
  if (!ok) {
    return json({ ok: false, message: t('component.articleComments.commentFailed') }, 400);
  }

  await cacheDel(`comment:count:${parsed.data.articleId}`);
  const count = await getCommentCount(parsed.data.articleId);

  return json({
    ok: true,
    message: ok==='PENDING' ? t('status.pendingReview') : t('component.articleComments.commentSuccess'),
    reload: true,
    count,
  });
}
