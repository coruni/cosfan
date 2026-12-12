import type { APIContext } from 'astro';
import { getSession } from './context';
import type { Session } from './session';

/** 取当前会话；同一请求内只解析一次 */
export async function requireSession(context: APIContext): Promise<Session> {
  return getSession(context);
}

/**
 * 要求登录：未登录跳转登录页，并带上回跳地址。
 * 返回 null 表示已重定向（调用方应立即 return）。
 */
export async function requireUser(context: APIContext, redirectBase = '/login') {
  const session = await getSession(context);
  if (!session.isAuthenticated) {
    const target = `${redirectBase}?redirect=${encodeURIComponent(context.url.pathname + context.url.search)}`;
    return { session, redirect: target } as const;
  }
  return { session, redirect: null } as const;
}
