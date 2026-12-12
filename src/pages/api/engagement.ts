import type { APIContext } from 'astro';
import { json, localeOf, readBody, requireAuth } from '@/lib/api/handler';
import { toggleFavorite, toggleLike } from '@/lib/api/endpoints';
import { createTranslator } from '@/lib/i18n';

export const prerender = false;

/**
 * 点赞 / 收藏开关：POST /api/engagement
 * body: { articleId, action: 'like' | 'favorite', locale? }
 *
 * 同一个接口承接两种操作：两者都是「同一张复合主键表的开/关」，
 * 逻辑完全一致，拆成两个路由只会多一份鉴权与错误处理样板。
 */
export async function POST(context: APIContext): Promise<Response> {
  const { session, response } = await requireAuth(context);
  if (response) return response;

  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));

  const articleId = Number(body.articleId);
  if (!Number.isFinite(articleId) || articleId <= 0) {
    return json({ ok: false, message: t('article.actionFailed') }, 422);
  }

  const action = String(body.action ?? 'like');
  if (action !== 'like' && action !== 'favorite') {
    return json({ ok: false, message: t('article.actionFailed') }, 422);
  }

  const result =
    action === 'like'
      ? await toggleLike(articleId, session.auth)
      : await toggleFavorite(articleId, session.auth);

  if (!result.ok) {
    return json({ ok: false, message: t('article.actionFailed') }, 400);
  }

  const message =
    action === 'like'
      ? result.active
        ? t('article.liked')
        : t('article.unliked')
      : result.active
        ? t('article.favorited')
        : t('article.unfavorited');

  return json({ ok: true, message, active: result.active, count: result.count });
}