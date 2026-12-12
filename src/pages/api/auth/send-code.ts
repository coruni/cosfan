import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { sendVerificationCode } from '@/lib/api/endpoints';
import { getAuthContext } from '@/lib/auth/session';
import { createTranslator } from '@/lib/i18n';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const t = createTranslator(localeOf(context, body));
  const email = typeof body.email === 'string' ? body.email.trim() : '';

  if (!email) {
    return json({ ok: false, message: t('validation.validEmail') }, 422);
  }

  const ok = await sendVerificationCode(
    { email, type: typeof body.type === 'string' ? body.type : 'register' },
    getAuthContext(context.cookies),
  );

  return json({
    ok,
    message: ok ? t('toast.codeSent') : t('toast.sendCodeFailed'),
  });
}
