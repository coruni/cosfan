import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { ADMIN_PATHS } from '@/lib/admin/resources';
import { adminRequest } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { cacheInvalidate } from '@/lib/cache';
import { invalidateStorageConfig } from '@/lib/storage/config';
import { getDb } from '@/lib/db/client';
import { fillCoserImages } from '@/lib/db/coser-images';

export const prerender = false;

/** 需要预先转成数字的表单字段，排序值由数据层验证。 */
const NUMERIC_FIELDS = new Set([
  'wallet',
  'viewPrice',
  'points',
  'coserId',
  'workId',
  'characterId',
  'tagId',
  'articleId',
  'parentId',
  'roleId',
]);

/** 允许后台操作的资源 → 数据层路径 */
function resolvePath(key: string): string | null {
  return ADMIN_PATHS[key] ?? null;
}

/**
 * 后台通用 CRUD：/api/admin/{resource}
 * body 需带 _action=create|update|delete，update/delete 还需 id。
 * 全部写入本地数据库（adminRequest），不再转发上游。
 */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const t = createTranslator(locale);

  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: t('admin.unauthorized') }, 403);
  }

  const key = context.params.resource ?? '';
  const base = resolvePath(key);
  if (!base) {
    return json({ ok: false, message: t('admin.operationFailed') }, 404);
  }

  const action = String(body._action ?? 'create');
  if (key === 'categories' && action === 'fillImages') {
    const db = getDb();
    if (!db) return json({ ok: false, message: t('admin.operationFailed') }, 503);
    try {
      const count = await fillCoserImages(db, null);
      return json({ ok: true, count });
    } catch (error) {
      console.error('[coser] 批量补图失败', error);
      return json({ ok: false, message: t('admin.operationFailed') }, 500);
    }
  }
  const id = body.id === undefined || body.id === null ? '' : String(body.id);

  if ((action === 'update' || action === 'delete') && !id) {
    return json({ ok: false, message: t('admin.operationFailed') }, 422);
  }

  const payload: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(body)) {
    if (field === '_action' || field === 'locale') continue;
    if (field === 'id') {
      payload.id = id || undefined;
      continue;
    }
    if (typeof value !== 'string') {
      payload[field] = value;
      continue;
    }

    const trimmed = value.trim();
    if (field === 'membershipExpiredAt') {
      payload[field] = trimmed ? new Date(trimmed).toISOString() : null;
      continue;
    }
    payload[field] = NUMERIC_FIELDS.has(field) ? Number(trimmed) || 0 : trimmed;
  }

  if(key==='articles' && action==='create') payload.authorId=session.user?.id;
  if (key === 'categories' && action !== 'delete') {
    const policy = payload.nsfwAllArticles;
    if (policy === '' || policy === undefined) delete payload.nsfwAllArticles;
    else if (policy === 'true' || policy === 'false') payload.nsfwAllArticles = policy === 'true';
    else if (typeof policy !== 'boolean') {
      return json({ ok: false, message: t('admin.operationFailed') }, 422);
    }
  }
  const method = action === 'delete' ? 'DELETE' : action === 'update' ? 'PATCH' : 'POST';

  const result = await adminRequest<unknown>(base, {
    method,
    body: action === 'delete' ? { id } : payload,
  });

  if (result === null) {
    return json({ ok: false, message: t('admin.operationFailed') }, 400);
  }

  // 数据变更后清掉相关缓存，避免前台看到旧列表
  const prefixes = new Set<string>();
  if (key === 'categories') {
    prefixes.add('coser');
    if (payload.nsfwAllArticles !== undefined || action === 'delete') {
      prefixes.add('article:');
      prefixes.add('character:list');
    }
  }
  if (key === 'characters' || key === 'parodies') {
    prefixes.add('character');
    prefixes.add('work');
  }
  if (key === 'articles') {
    prefixes.add('article');
    // 表单允许直接填名字，保存时可能顺手新建了 Coser / 角色
    if (body.coserName) prefixes.add('coser');
    if (body.characterName) prefixes.add('character');
    if (body.workName) prefixes.add('work');
  }
  if (key === 'config') {
    prefixes.add('config:');
    invalidateStorageConfig();
  }
  for (const prefix of prefixes) await cacheInvalidate(prefix);

  const message =
    action === 'create'
      ? t('admin.createSuccess')
      : action === 'delete'
        ? t('admin.deleteSuccess')
        : t('admin.updateSuccess');

  if (key === 'parodies' && action === 'create') {
    const count = (result as { castCount: number }).castCount;
    const cast = locale === 'zh' ? `已导入 ${count} 位角色` : `Imported ${count} characters`;
    return json({ ok: true, message: `${message} · ${cast}`, reload: true });
  }
  return json({ ok: true, message, reload: true });
}
