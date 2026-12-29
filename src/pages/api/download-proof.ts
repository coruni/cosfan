import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { getProofStore } from '@/lib/proofs';
import { resolveDeviceId } from '@/lib/auth/session';
import { getArticleDownloads } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const articleId = String(body.id ?? '');
  if (!/^[1-9]\d{0,15}$/.test(articleId)) return json({ ok: false }, 422);

  const device = resolveDeviceId(context.cookies);
  const ip = context.clientAddress;
  try {
    const proofs = await getProofStore();
    if (body.action === 'challenge') {
      const challenge = await proofs.issue(ip, articleId, device);
      if (!challenge) return json({ ok: false, message: t('article.downloadLimit') }, 429);
      const response = json({ ok: true, challenge });
      response.headers.set('Cache-Control', 'private, no-store');
      return response;
    }

    if (typeof body.challenge !== 'string' || !await proofs.consume(body.challenge, ip, articleId, device, body.nonce)) {
      return json({ ok: false, message: t('article.downloadVerifyFailed') }, 400);
    }
  } catch {
    return json({ ok: false, message: t('article.downloadUnavailable') }, 503);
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
