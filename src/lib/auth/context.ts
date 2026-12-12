import type { APIContext } from 'astro';
import { resolveSession, type Session } from './session';
import { DEFAULT_LOCALE, LOCALES, type Locale } from '../constants';
import { stripLocale } from '../i18n';

/**
 * 按请求读取会话：写入 locals 缓存，避免同一请求内多次请求上游 /user/profile。
 */
export async function getSession(context: APIContext): Promise<Session> {
  if (context.locals.session) return context.locals.session;
  const session = await resolveSession(context.cookies);
  context.locals.session = session;
  return session;
}

/**
 * 当前语言。
 * 使用 originPathname（重写前的原始地址）判断，因为 /en/* 会被中间件重写为 /*，
 * 重写后的 url.pathname 已不含语言前缀。
 */
export function localeFromContext(context: APIContext): Locale {
  const raw =
    context.originPathname ??
    new URL(context.request.url).pathname;
  const first = raw.split('/').filter(Boolean)[0];
  return (LOCALES as readonly string[]).includes(first ?? '')
    ? (first as Locale)
    : DEFAULT_LOCALE;
}

/** 去掉语言前缀后的路径 */
export function pathnameOf(context: APIContext): string {
  const raw =
    context.originPathname ??
    new URL(context.request.url).pathname;
  return stripLocale(raw);
}
