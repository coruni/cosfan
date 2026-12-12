import type { APIContext } from 'astro';
import { logout } from '@/lib/auth/session';
import { localizePath } from '@/lib/i18n';
import { requestLocale } from '@/lib/api/handler';

export const prerender = false;

export async function POST(context: APIContext): Promise<Response> {
  await logout(context.cookies);
  const locale = requestLocale(context);
  return context.redirect(localizePath('/', locale), 303);
}
