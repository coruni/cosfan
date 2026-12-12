import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { adminRequest } from '@/lib/api/endpoints';
import { createTranslator } from '@/lib/i18n';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

/** 文章发布时需要「顺手新建」的关联数据 */
const TARGETS: Record<
  string,
  { path: string; cachePrefix: string; needsWork?: boolean }
> = {
  coser: { path: '/category', cachePrefix: 'coser' },
  work: { path: '/parody', cachePrefix: 'work' },
  character: { path: '/character', cachePrefix: 'character', needsWork: true },
};

interface CreatedEntity {
  id?: number | string;
  name?: string;
}

/**
 * 文章表单内联创建 Coser / 作品 / 角色。
 * 避免「先跳到对应管理页建好，再回来发文章」的往返。
 */
export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: 'forbidden' }, 403);
  }

  const body = await readBody(context);
  const locale = localeOf(context, body);
  const t = createTranslator(locale);

  const target = String(body.target ?? '');
  const config = TARGETS[target];
  if (!config) {
    return json({ ok: false, message: t('admin.operationFailed') }, 422);
  }

  const name = String(body.name ?? '').trim();
  if (!name) {
    return json({ ok: false, message: t('validation.categoryNameRequired') }, 422);
  }

  const payload: Record<string, unknown> = { name };

  const description = String(body.description ?? '').trim();
  if (description) payload.description = description;

  if (target === 'coser') {
    const avatar = String(body.avatar ?? '').trim();
    const cover = String(body.cover ?? '').trim();
    if (avatar) payload.avatar = avatar;
    if (cover) payload.cover = cover;
  }

  if (target === 'work') {
    const cover = String(body.cover ?? '').trim();
    if (cover) payload.cover = cover;
  }

  if (config.needsWork) {
    const workId = Number(body.workId) || 0;
    if (!workId) {
      return json({ ok: false, message: t('admin.quickCreate.needWork') }, 422);
    }
    payload.workId = workId;
  }

  const created = await adminRequest<CreatedEntity>(config.path, {
    method: 'POST',
    body: payload,
  });

  if (!created) {
    return json({ ok: false, message: t('admin.operationFailed') }, 400);
  }

  const id = Number(created.id);
  if (!Number.isFinite(id) || id <= 0) {
    return json({ ok: false, message: t('admin.operationFailed') }, 500);
  }

  await cacheInvalidate(config.cachePrefix);

  return json({
    ok: true,
    message: t('admin.quickCreate.success'),
    data: { id, name: created.name || name },
  });
}
