import { authLimit } from '@/lib/auth/limits';
import type { APIContext } from 'astro';
import { json, localeOf, readBody, translateFieldErrors } from '@/lib/api/handler';
import { loginSchema } from '@/lib/validation/forms';
import { flattenIssues } from '@/lib/validation/forms';
import { login } from '@/lib/api/endpoints';
import { persistTokens, resolveDeviceId } from '@/lib/auth/session';
import { localizePath } from '@/lib/i18n';
import { createTranslator } from '@/lib/i18n';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const limited = await authLimit('login', context.clientAddress, locale);
  if (limited) return limited;
  const t = createTranslator(locale);

  const parsed = loginSchema.safeParse(body);

  if (!parsed.success) {
    return json(
      {
        ok: false,
        message: t('toast.loginFailed'),
        errors: translateFieldErrors(context, flattenIssues(parsed.error), locale),
      },
      422,
    );
  }

  const deviceId = resolveDeviceId(context.cookies);
  const result = await login(parsed.data, {
    deviceId,
    deviceType: 'web',
  });

  if (!result.ok || !result.tokens) {
    return json({ ok: false, message: result.message ?? t('toast.loginFailedCheck') }, 401);
  }

  persistTokens(context.cookies, result.tokens);
  await cacheInvalidate('article:');
  await cacheInvalidate('comment:');

  const redirect = typeof body.redirect === 'string' && /^\/(?![\/\\])/.test(body.redirect)
    ? body.redirect
    : localizePath('/', locale);

  return json({ ok: true, message: t('toast.loginSuccess'), redirect });
}
