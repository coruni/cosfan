import { authLimit } from '@/lib/auth/limits';
import type { APIContext } from 'astro';
import { json, localeOf, readBody, translateFieldErrors } from '@/lib/api/handler';
import { registerSchema, flattenIssues } from '@/lib/validation/forms';
import { register } from '@/lib/api/endpoints';
import { persistTokens, resolveDeviceId } from '@/lib/auth/session';
import { createTranslator, localizePath } from '@/lib/i18n';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const limited = await authLimit('register', context.clientAddress, locale);
  if (limited) return limited;
  const t = createTranslator(locale);

  const parsed = registerSchema.safeParse(body);

  if (!parsed.success) {
    return json(
      {
        ok: false,
        message: t('toast.registerFailed'),
        errors: translateFieldErrors(context, flattenIssues(parsed.error), locale),
      },
      422,
    );
  }

  const { username, email, password, code, inviteCode } = parsed.data;
  const payload: Record<string, unknown> = { username, email, password };
  if (code) payload.verificationCode = code;
  if (inviteCode) payload.inviteCode = inviteCode;

  const deviceId = resolveDeviceId(context.cookies);
  const result = await register(payload, { deviceId, deviceType: 'web' });

  if (!result.ok || !result.tokens) {
    return json(
      { ok: false, message: result.message ?? t('toast.registerFailedRetry') },
      400,
    );
  }

  persistTokens(context.cookies, result.tokens);
  return json({
    ok: true,
    message: t('toast.registerSuccess'),
    redirect: localizePath('/', locale),
  });
}
