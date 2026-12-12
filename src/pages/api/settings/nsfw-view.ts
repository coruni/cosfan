import type { APIContext } from 'astro';
import { json, localeOf, readBody, toBool } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { updateUserConfig } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

/**
 * 保存「显示敏感内容」偏好。
 * nsfwView=true  → 详情页展示原图
 * nsfwView=false → 详情页展示烘焙模糊图（默认）
 */
export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));

  if (!session.isAuthenticated) {
    return json({ ok: false, message: t('toast.loginFailed') }, 401);
  }

  const ok = await updateUserConfig({ nsfwView: toBool(body.nsfwView) }, session.auth);
  if (!ok) {
    return json({ ok: false, message: t('toast.updateFailed') }, 400);
  }

  // 详情接口有缓存（article:{id}），切换偏好后清一次，避免读到旧的原图/模糊图
  await cacheInvalidate('article:');
  return json({ ok: true, message: t('toast.settingsSaved'), reload: true });
}
