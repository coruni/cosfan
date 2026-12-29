import { authLimit } from '@/lib/auth/limits';
import type { APIContext } from 'astro';
import { json, localeOf, readBody, translateFieldErrors } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { changePasswordSchema, flattenIssues } from '@/lib/validation/forms';
import { changePassword } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const limited = await authLimit('password', context.clientAddress, locale);
  if (limited) return limited;
  const t = createTranslator(locale);

  if (!session.isAuthenticated) {
    return json({ ok: false, message: t('toast.loginFailed') }, 401);
  }

  const parsed = changePasswordSchema.safeParse(body);
  if (!parsed.success) {
    return json(
      {
        ok: false,
        message: t('toast.passwordChangeFailed'),
        errors: translateFieldErrors(context, flattenIssues(parsed.error), locale),
      },
      422,
    );
  }

  const result = await changePassword(
    { oldPassword: parsed.data.oldPassword, newPassword: parsed.data.newPassword },
    session.auth,
  );

  if (!result.ok) {
    return json(
      { ok: false, message: result.message ?? t('toast.passwordChangeFailed') },
      400,
    );
  }

  return json({ ok: true, message: t('toast.passwordChanged') });
}
