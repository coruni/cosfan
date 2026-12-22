import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { isIngestAuthorized } from '@/lib/ingest/auth';
import { EnrichError, enrichCharacter, enrichCoserInfo } from '@/lib/enrich';

export const prerender = false;

/**
 * 采集工具的自动补全：GET /api/ingest/enrich
 *   ?type=character&work=原神&name=甘雨  → Bangumi 百科（动画/游戏/书籍/三次元）+ AniList 兜底
 *   ?type=coser&name=@handle | 名字 | 微博/X 主页链接  → X / 微博
 *
 * 鉴权与入库端点一致（Bearer / X-API-Key / X-Ingest-Token 任选其一）。
 */
export async function GET(context: APIContext): Promise<Response> {
  if (!(await isIngestAuthorized(context.request))) {
    return json({ ok: false, message: '未授权' }, 401);
  }

  const url = context.url;
  const type = (url.searchParams.get('type') ?? '').toLowerCase();
  const name = (url.searchParams.get('name') ?? '').trim();
  const work = (url.searchParams.get('work') ?? '').trim();

  if (!name) return json({ ok: false, message: '名称为空' }, 422);

  try {
    if (type === 'character') {
      if (!work) return json({ ok: false, message: '角色查询需要作品名' }, 422);
      return json({ ok: true, data: await enrichCharacter(work, name) });
    }
    if (type === 'coser') {
      return json({ ok: true, data: await enrichCoserInfo(name) });
    }
    return json({ ok: false, message: '未知的补全类型' }, 422);
  } catch (error) {
    const message =
      error instanceof EnrichError ? error.message : error instanceof Error ? error.message : '补全失败';
    return json({ ok: false, message }, 404);
  }
}
