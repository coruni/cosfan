import type { APIContext } from 'astro';
import { json as responseJson, localeOf, readBody, type ApiPayload } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { getProofStore } from '@/lib/proofs';
import { resolveDeviceId } from '@/lib/auth/session';
import { getArticleDownloads } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

function json(payload: ApiPayload, status = 200) {
  const response = responseJson(payload, status);
  response.headers.set('Cache-Control', 'private, no-store');
  if (status === 429) response.headers.set('Retry-After', '60');
  return response;
}

export async function POST(context: APIContext): Promise<Response> {
  if (context.request.headers.get('sec-fetch-site') === 'cross-site') return json({ ok: false }, 403);
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const articleId = typeof body.id === 'string' || typeof body.id === 'number' ? String(body.id) : '';
  if (!/^[1-9]\d{0,15}$/.test(articleId) || !Number.isSafeInteger(Number(articleId))) return json({ ok: false }, 422);

  if (body.action !== 'challenge' && (typeof body.challenge !== 'string' ||
    !/^[a-f0-9]{40}$/.test(body.challenge) || !Number.isSafeInteger(body.nonce) || Number(body.nonce) < 0)) {
    return json({ ok: false, message: t('article.downloadVerifyFailed') }, 400);
  }

  const device = resolveDeviceId(context.cookies);
  const ip = context.clientAddress;
  try {
    const proofs = await getProofStore();
    if (body.action === 'challenge') {
      const challenge = await proofs.issue(ip, articleId, device);
      if (!challenge) return json({ ok: false, message: t('article.downloadLimit') }, 429);
      return json({ ok: true, challenge });
    }

    if (typeof body.challenge !== 'string' || !await proofs.consume(body.challenge, ip, articleId, device, body.nonce)) {
      return json({ ok: false, message: t('article.downloadVerifyFailed') }, 400);
    }
  } catch {
    return json({ ok: false, message: t('article.downloadUnavailable') }, 503);
  }

  const session = await getSession(context);
  const downloads = await getArticleDownloads(articleId, session.auth);

  if (!downloads.length) return json({ ok: false, message: t('article.noDownloadResources') }, 404);
  return json({
    ok: true,
    downloads: downloads.map((item) => ({
      type: item.type,
      url: item.url,
      password: item.password,
      extractionCode: item.extractionCode,
      typeLabel: t(`article.downloadType.${item.type || 'other'}`),
    })),
  });
}
