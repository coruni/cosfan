import { mergeAliases } from '../aliases';
import { workCast } from '../enrich/work-cast';
import { gameAliases } from '../enrich/game-rosters';
import { cacheInvalidate } from '../cache';
import type { Prisma } from '@/generated/prisma/client';
import { randomBytes } from 'node:crypto';
import { getDb } from './client';
import { localizeProfileImages } from '../storage/remote';

/**
 * 分类（coser）/ 作品 / 角色的 find-or-create。
 *
 * 采集工具入库与后台文章表单共用：同名（忽略大小写）一律复用，
 * 找不到才新建，避免同一实体在库里堆出多行。
 *
 * profile 是可选资料（头像 / 背景 / 简介 / 封面）：新建时写入；
 * 复用已有实体时**只补空字段**，不覆盖后台已经维护好的内容。
 */

export type Db = NonNullable<ReturnType<typeof getDb>>;

export interface EntityProfile {
  aliases?: unknown;
  description?: unknown;
  avatar?: unknown;
  background?: unknown;
  cover?: unknown;
}

/** 生成尽量可读、且保证唯一的 slug；中文名直接用短随机串 */
export function slugOf(name: string): string {
  const ascii = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (ascii.length >= 2) return ascii.slice(0, 60);
  return `c${randomBytes(4).toString('hex')}`;
}

export function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}

type ProfileKey = 'aliases' | 'description' | 'avatar' | 'background' | 'cover';

function wantedProfile(profile: EntityProfile | undefined, keys: ProfileKey[]) {
  const out: Partial<Record<ProfileKey, string>> = {};
  if (!profile) return out;
  for (const key of keys) {
    const value = clean(profile[key]);
    if (value) out[key] = value;
  }
  return out;
}

/** 复用已有实体时只补空字段，避免覆盖后台维护的资料 */
function missingProfile(
  row: Record<string, unknown>,
  profile: EntityProfile | undefined,
  keys: ProfileKey[],
) {
  const out: Partial<Record<ProfileKey, string>> = {};
  if (!profile) return out;
  for (const key of keys) {
    const value = clean(profile[key]);
    if (value && !clean(row[key])) out[key] = value;
  }
  return out;
}

/** 分类（= coser）：先按名字找，找不到才建 */
export async function ensureCategory(db: Db, name: string, profile?: EntityProfile) {
  const existing = await db.category.findFirst({
    where: { name: { equals: name, mode: 'insensitive' } },
    orderBy: { id: 'asc' },
  });
  if (existing) {
    const patch = await localizeProfileImages(
      missingProfile(
        existing as unknown as Record<string, unknown>,
        profile,
        ['description', 'avatar', 'background', 'cover'],
      ),
    );
    if (Object.keys(patch).length === 0) return { row: existing, state: 'reused' as const };
    const row = await db.category.update({ where: { id: existing.id }, data: patch });
    return { row, state: 'reused' as const };
  }

  const data = {
    name,
    slug: slugOf(name),
    status: 'ENABLED',
    ...(await localizeProfileImages(
      wantedProfile(profile, ['description', 'avatar', 'background', 'cover']),
    )),
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    // slug 撞车：换一个再来，第三次仍失败就交给上层
    if (attempt > 0) data.slug = `c${randomBytes(4).toString('hex')}`;
    try {
      const row = await db.category.create({ data });
      return { row, state: 'created' as const };
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  throw new Error('分类创建失败');
}

export async function createWorkWithCast(db: Db, data: Prisma.WorkCreateInput) {
  const cast = await workCast(data.name.trim());
  const row = await db.work.create({
    data: {
      ...data,
      aliases: mergeAliases(data.name, data.aliases, gameAliases(data.name)),
      ...(cast.length ? { characters: { createMany: { data: cast } } } : {}),
    },
  });
  if (cast.length) await cacheInvalidate('character');
  return { row, castCount: cast.length };
}

/** 作品优先按主名复用，再检查唯一匹配的完整别名。 */
export async function ensureWork(db: Db, name: string, profile?: EntityProfile) {
  const existing = await db.work.findFirst({
    where: { name: { equals: name, mode: 'insensitive' } },
    orderBy: { id: 'asc' },
  }) ?? await uniqueAlias(db, name);
  if (existing) {
    const patch = await localizeProfileImages(
      missingProfile(
        existing as unknown as Record<string, unknown>,
        profile,
        ['description', 'avatar', 'background', 'cover'],
      ),
    );
    if (profile?.aliases) patch.aliases = mergeAliases(existing.name, existing.aliases, profile.aliases);
    if (Object.keys(patch).length === 0) return { row: existing, state: 'reused' as const };
    const row = await db.work.update({ where: { id: existing.id }, data: patch });
    return { row, state: 'reused' as const };
  }

  const { row, castCount } = await createWorkWithCast(db, {
    name,
    aliases: mergeAliases(name, profile?.aliases),
    status: 'ENABLED',
    ...(await localizeProfileImages(
      wantedProfile(profile, ['description', 'avatar', 'background', 'cover']),
    )),
  });
  return { row, state: 'created' as const, castCount };
}

async function uniqueAlias(db: Db, name: string) {
  const rows = await db.work.findMany({ where: { aliases: { contains: name, mode: 'insensitive' } } });
  const exact = rows.filter(row => row.aliases.toLowerCase().split('\n').includes(name.toLowerCase()));
  return exact.length === 1 ? exact[0] : null;
}

/** 角色：同名且同作品才算同一个 */
export async function ensureCharacter(
  db: Db,
  name: string,
  workId: bigint | null | undefined,
  profile?: EntityProfile,
) {
  let existing = await db.character.findFirst({
    where: {
      name: { equals: name, mode: 'insensitive' },
      ...(workId ? { workId } : {}),
    },
    orderBy: { id: 'asc' },
  });
  if (!existing && workId) {
    const rows = await db.character.findMany({ where: { workId, aliases: { contains: name, mode: 'insensitive' } } });
    const exact = rows.filter(row => row.aliases.toLowerCase().split('\n').includes(name.toLowerCase()));
    if (exact.length === 1) existing = exact[0];
  }
  if (existing) {
    const patch = await localizeProfileImages(
      missingProfile(
        existing as unknown as Record<string, unknown>,
        profile,
        ['description', 'avatar', 'background'],
      ),
    );
    if (profile?.aliases) patch.aliases = mergeAliases(existing.name, existing.aliases, profile.aliases);
    if (Object.keys(patch).length === 0) return { row: existing, state: 'reused' as const };
    const row = await db.character.update({ where: { id: existing.id }, data: patch });
    return { row, state: 'reused' as const };
  }

  const row = await db.character.create({
    data: {
      name,
      aliases: mergeAliases(name, profile?.aliases),
      ...(workId ? { workId } : {}),
      ...(await localizeProfileImages(
        wantedProfile(profile, ['description', 'avatar', 'background']),
      )),
    },
  });
  return { row, state: 'created' as const };
}
