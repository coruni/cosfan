import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { EnrichError, enrichCharacter, enrichCoserInfo, enrichWorkInfo } from '@/lib/enrich';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';

export const prerender = false;

/**
 * 后台自动补全：GET /api/admin-options/enrich
 *   ?target=work&name=原神
 *   ?target=character&name=甘雨&workId=1（或 work=原神）
 *   ?target=coser&name=@handle | 名字 | 微博/X 主页链接
 *
 * 后台新建 / 编辑弹窗里的「自动获取资料」按钮走这里，
 * 返回的数据由前端回填到对应表单字段。
 */
export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const url = context.url;
  const target = (url.searchParams.get('target') ?? '').toLowerCase();
  const name = (url.searchParams.get('name') ?? '').trim();
  let work = (url.searchParams.get('work') ?? '').trim();

  if (!name) return json({ ok: false, message: '名称为空' }, 422);

  try {
    if (target === 'work') {
      return json({ ok: true, data: await enrichWorkInfo(name) });
    }
    if (target === 'character') {
      const workId = Number(url.searchParams.get('workId')) || 0;
      if (!work && workId) {
        const db = getDb();
        const row = db
          ? await db.work.findUnique({ where: { id: BigInt(workId) }, select: { name: true } })
          : null;
        work = row?.name ?? '';
      }
      if (!work) return json({ ok: false, message: '角色查询需要先选择作品' }, 422);
      return json({ ok: true, data: await enrichCharacter(work, name) });
    }
    if (target === 'coser') {
      return json({ ok: true, data: await enrichCoserInfo(name) });
    }
    return json({ ok: false, message: '未知的补全类型' }, 422);
  } catch (error) {
    const message =
      error instanceof EnrichError ? error.message : error instanceof Error ? error.message : '补全失败';
    return json({ ok: false, message }, 404);
  }
}
