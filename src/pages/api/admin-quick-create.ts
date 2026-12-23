import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { ensureCategory, ensureCharacter, ensureWork } from '@/lib/db/entities';
import { createTranslator } from '@/lib/i18n';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { cacheInvalidate } from '@/lib/cache';

export const prerender = false;

/** 文章发布时需要「顺手新建」的关联数据 */
const TARGETS: Record<string, { cachePrefix: string }> = {
  coser: { cachePrefix: 'coser' },
  work: { cachePrefix: 'work' },
  character: { cachePrefix: 'character' },
};

/**
 * 文章表单内联创建 Coser / 作品 / 角色。
 *
 * 与采集入库使用同一套 find-or-create：同名（忽略大小写）直接复用，
 * 并且只在实体需要新建 / 字段为空时写入头像、背景、简介等资料。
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

  const db = getDb();
  if (!db) return json({ ok: false, message: t('admin.operationFailed') }, 503);

  const name = String(body.name ?? '').trim();
  if (!name) {
    return json({ ok: false, message: t('validation.coserNameRequired') }, 422);
  }

  const profile = {
    aliases: body.aliases,
    description: body.description,
    avatar: body.avatar,
    background: body.background,
    cover: body.cover,
  };

  try {
    const result =
      target === 'coser'
        ? await ensureCategory(db, name, profile)
        : target === 'work'
          ? await ensureWork(db, name, profile)
          : await (async () => {
              const workId = Number(body.workId) || 0;
              if (!workId) throw new Error(t('admin.quickCreate.needWork'));
              return ensureCharacter(db, name, BigInt(workId), profile);
            })();

    const id = Number(result.row.id);
    if (!Number.isFinite(id) || id <= 0) {
      return json({ ok: false, message: t('admin.operationFailed') }, 500);
    }

    await cacheInvalidate(config.cachePrefix);

    return json({
      ok: true,
      message:
        result.state === 'reused'
          ? locale === 'zh'
            ? '已存在同名项，直接复用'
            : 'Existing item reused'
          : 'castCount' in result
            ? locale === 'zh' ? `作品已创建，已导入 ${result.castCount} 位角色`
              : `Work created. Imported ${result.castCount} characters.`
            : t('admin.quickCreate.success'),
      data: { id, name: result.row.name || name, state: result.state },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : t('admin.operationFailed');
    return json({ ok: false, message }, 422);
  }
}
