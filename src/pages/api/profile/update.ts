import type { APIContext } from 'astro';
import { json, localeOf, readBody, translateFieldErrors } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { flattenIssues, profileUpdateSchema } from '@/lib/validation/forms';
import { updateProfile } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { cacheDel, cacheKey } from '@/lib/cache';

export const prerender = false;

/** 保存个人资料（昵称 / 简介 / 头像） */
export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const t = createTranslator(locale);

  if (!session.isAuthenticated || !session.user) {
    return json({ ok: false, message: t('toast.loginFailed') }, 401);
  }

  const parsed = profileUpdateSchema.safeParse(body);

  if (!parsed.success) {
    return json(
      {
        ok: false,
        message: t('toast.updateFailed'),
        errors: translateFieldErrors(context, flattenIssues(parsed.error), locale),
      },
      422,
    );
  }

  const payload = Object.fromEntries(
    Object.entries(parsed.data).filter(([, value]) => value !== undefined && value !== ''),
  );

  const ok = await updateProfile(session.user.id, payload, session.auth);
  if (!ok) {
    return json({ ok: false, message: t('toast.updateFailed') }, 400);
  }

  await cacheDel(cacheKey.user(session.user.id));

  return json({ ok: true, message: t('toast.profileUpdateSuccess'), reload: true });
}
