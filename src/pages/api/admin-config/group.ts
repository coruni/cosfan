import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { saveConfigGroup } from '@/lib/api/endpoints';
import { validateConfigItems } from '@/lib/config/validate';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

/** 按分组批量保存配置（写入本地 configs 表） */
export async function POST(context: APIContext): Promise<Response> {
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const t = createTranslator(locale);

  const session = await getSession(context);
  if (!session.isAuthenticated || !isAdmin(session.user)) {
    return json({ ok: false, message: t('admin.unauthorized') }, 403);
  }

  const items = Array.isArray(body.items)
    ? (body.items as Array<Record<string, unknown>>).filter((item) => item && item.key)
    : [];

  if (items.length === 0) {
    return json({ ok: false, message: t('admin.operationFailed') }, 422);
  }

  const payload = items.map((item) => ({
    id: Number(item.id) || undefined,
    key: String(item.key),
    value:
      item.value === undefined || item.value === null
        ? ''
        : typeof item.value === 'boolean'
          ? String(item.value)
          : String(item.value),
    description: item.description === undefined ? undefined : String(item.description),
  }));

  // 审核判定相关的配置：保存前校验，非法值直接拒绝（否则会静默回退默认、后台看不出问题）
  const invalid = validateConfigItems(payload);
  if (invalid) {
    return json({ ok: false, message: invalid.message, key: invalid.key }, 422);
  }

  const saved = await saveConfigGroup(payload);

  if (!saved) {
    return json({ ok: false, message: t('admin.operationFailed') }, 400);
  }

  await cacheInvalidate('config:');

  return json({ ok: true, message: t('admin.updateSuccess'), reload: true });
}
