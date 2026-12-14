import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { adminList } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';

export const prerender = false;

interface CharacterOption {
  id?: number;
  name?: string;
  workId?: number;
  work?: { id?: number; name?: string } | null;
}

/** 角色下拉：可按作品筛选，也可按名字远程检索（跨作品） */
export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const workId = context.url.searchParams.get('workId') ?? '';
  const q = (context.url.searchParams.get('q') ?? '').trim();
  const query: Record<string, unknown> = { limit: 200 };
  if (workId) query.workId = workId;
  if (q) query.q = q;

  const result = await adminList<CharacterOption>('/character', query, session.auth);

  return json({
    ok: true,
    data: result.data
      .filter((item) => item?.id !== undefined)
      .map((item) => ({
        id: item.id,
        name: item.name ?? '',
        workId: item.workId ?? item.work?.id ?? null,
        workName: item.work?.name ?? null,
      })),
  });
}
