import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { verifyTurnstileToken } from '@/lib/turnstile';
import { getArticleDownloads } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

/** 从代理头里取真实客户端 IP（Turnstile 校验可选传 remoteip） */
function clientIp(context: APIContext): string | undefined {
  const headers = context.request.headers;
  const forwarded = headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  return (
    headers.get('cf-connecting-ip')?.trim() || headers.get('x-real-ip')?.trim() || undefined
  );
}

/**
 * 人机验证 token 校验：成功后才下发下载资源。
 *
 * 地址只在这个响应里出现，不进首屏 HTML —— 否则 View Source 就能拿到链接，
 * 前端门禁形同虚设。
 */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const articleId = String(body.id ?? '').trim();

  if (!token || !articleId) {
    return json({ ok: false, message: t('article.downloadVerifyFailed') }, 422);
  }

  const result = await verifyTurnstileToken(token, clientIp(context));
  if (!result.ok) {
    return json({ ok: false, message: t('article.downloadVerifyFailed') }, 400);
  }

  const session = await getSession(context);
  const downloads = await getArticleDownloads(articleId, session.auth);

  const response = json({
    ok: true,
    downloads: downloads.map((item) => ({
      type: item.type,
      url: item.url,
      password: item.password,
      extractionCode: item.extractionCode,
      typeLabel: t(`article.downloadType.${item.type || 'other'}`),
    })),
  });
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
