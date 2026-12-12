import type { APIContext } from 'astro';
import { isAdmin } from '@/lib/auth/session';
import { localizePath } from '@/lib/i18n';
import { pageContext, type PageContext } from '@/lib/page';

/**
 * 后台权限守卫：非管理员重定向回首页。
 *
 * 必须在**页面 frontmatter**里调用——Astro 组件（.astro view）中返回 Response 无效，
 * 只有 page / endpoint 的返回值会真正成为响应。
 *
 *   const denied = await adminGuard(Astro);
 *   if (denied) return denied;
 */
export async function adminGuard(
  context: APIContext,
  ctx?: PageContext,
): Promise<Response | null> {
  const page = ctx ?? (await pageContext(context));
  if (isAdmin(page.session.user)) return null;
  return context.redirect(localizePath('/', page.locale), 302);
}
