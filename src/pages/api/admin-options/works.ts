import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { adminList } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';

export const prerender = false;

interface WorkOption {
  id?: number;
  name?: string;
}

/** 作品下拉：支持按名字远程检索（新建文章页首屏只带少量选项，其余输入时按需查） */
export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const q = (context.url.searchParams.get('q') ?? '').trim();
  const query: Record<string, unknown> = { limit: 50 };
  if (q) query.q = q;

  const result = await adminList<WorkOption>('/parody', query, session.auth);

  return json({
    ok: true,
    data: result.data
      .filter((item) => item?.id !== undefined)
      .map((item) => ({ id: item.id, name: item.name ?? '' })),
  });
}
