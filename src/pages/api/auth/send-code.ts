import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { sendCode } from '@/lib/auth/email';
import { getPublicConfig } from '@/lib/api/endpoints';
import { createTranslator } from '@/lib/i18n';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const email = typeof body.email === 'string' ? body.email.trim() : '';

  if (!email) {
    return json({ ok: false, message: t('validation.validEmail') }, 422);
  }

  const purpose = body.type === 'reset' ? 'reset' : 'register';
  const config = await getPublicConfig();
  const allowed =
    purpose === 'reset' ||
    (config.user_registration_enabled !== false && config.user_email_verification);
  const ok = !!allowed && (await sendCode(email, purpose, context.clientAddress));

  return json(
    {
      ok,
      message: !ok
        ? t('toast.sendCodeFailed')
        : purpose === 'register'
          ? t('toast.codeSent')
          : localeOf(context, body) === 'en'
            ? 'If the email is registered, check your inbox.'
            : '如果邮箱已注册，请查收验证码。',
    },
    ok ? 200 : 422,
  );
}
