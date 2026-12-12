import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { verifyTurnstile } from '@/lib/api/endpoints';

export const prerender = false;

/** 人机验证 token 校验：成功才允许前端展示下载入口 */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const token = typeof body.token === 'string' ? body.token.trim() : '';

  if (!token) {
    return json({ ok: false, message: t('article.downloadVerifyFailed') }, 422);
  }

  const success = await verifyTurnstile(token);
  if (!success) {
    return json({ ok: false, message: t('article.downloadVerifyFailed') }, 400);
  }

  return json({ ok: true });
}
