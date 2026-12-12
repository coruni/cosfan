import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { adminList } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';

export const prerender = false;

/** 角色下拉：按作品筛选（文章表单级联用） */
export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const workId = context.url.searchParams.get('workId') ?? '';
  const query: Record<string, unknown> = { limit: 200 };
  if (workId) query.workId = workId;

  const result = await adminList<{ id?: number; name?: string }>('/character', query, session.auth);

  return json({
    ok: true,
    data: result.data
      .filter((item) => item?.id !== undefined)
      .map((item) => ({ id: item.id, name: item.name ?? '' })),
  });
}
