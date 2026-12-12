import type { APIContext } from 'astro';
import { json, localeOf, readBody, toBool } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { notificationConfigSchema } from '@/lib/validation/forms';
import { updateUserConfig } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

/** 保存通知偏好：三个开关总是整体提交（未勾选即 false） */
export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));

  if (!session.isAuthenticated) {
    return json({ ok: false, message: t('toast.loginFailed') }, 401);
  }

  const parsed = notificationConfigSchema.safeParse({
    enableSystemNotification: toBool(body.enableSystemNotification),
    enableCommentNotification: toBool(body.enableCommentNotification),
    enableLikeNotification: toBool(body.enableLikeNotification),
  });

  if (!parsed.success) {
    return json({ ok: false, message: t('toast.updateFailed') }, 422);
  }

  const ok = await updateUserConfig(parsed.data, session.auth);
  if (!ok) {
    return json({ ok: false, message: t('toast.updateFailed') }, 400);
  }

  return json({ ok: true, message: t('toast.settingsSaved') });
}
