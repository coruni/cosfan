import { cached } from '../cache';
import { enrichCharacterFromAniList } from './anilist';
import { enrichCharacterFromBangumi, type EnrichedCharacter } from './bangumi';
import { enrichCoser, type EnrichedCoser } from './coser';
import { EnrichError } from './http';
import { localizeRemoteImage } from '../storage/remote';

export type { EnrichedCharacter, EnrichedCoser };
export { EnrichError };

const TTL = 24 * 60 * 60;

/** 把外部图片（头像 / 背景）落到站点本地 uploads 或多 S3，返回站内 URL */
async function localizeImages<T extends { avatar: string; background: string }>(
  result: T,
): Promise<T> {
  const [avatar, background] = await Promise.all([
    localizeRemoteImage(result.avatar),
    localizeRemoteImage(result.background),
  ]);
  return { ...result, avatar, background };
}

/**
 * 角色资料：Bangumi 优先（中文名/简介更完整），失败或没匹配到再用 AniList。
 * Bangumi 在当前网络不可达时会快速超时并回退，不会阻塞太久。
 */
export async function enrichCharacter(
  work: string,
  character: string,
): Promise<EnrichedCharacter> {
  const workName = work.trim();
  const characterName = character.trim();
  if (!characterName) throw new EnrichError('角色名称为空', 'character');
  if (!workName) throw new EnrichError('需要先填写作品名才能查询角色', 'character');

  const key = `enrich:character:${workName}:${characterName}`;
  return cached(key, TTL, async () => {
    // 两边并发：Bangumi 优先，但最多等 3 秒，避免网络不通时拖慢整次查询
    const bangumiPromise = enrichCharacterFromBangumi(workName, characterName).catch(() => null);
    const anilistPromise = enrichCharacterFromAniList(workName, characterName).catch(() => null);

    const bangumi = await Promise.race([
      bangumiPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (bangumi) return localizeImages(bangumi);

    const anilist = await anilistPromise;
    if (anilist) return localizeImages(anilist);

    // AniList 也没有时，再给 Bangumi 一次机会（它可能只是慢）
    const lateBangumi = await bangumiPromise;
    if (lateBangumi) return localizeImages(lateBangumi);

    throw new EnrichError('Bangumi / AniList 都没有找到匹配角色', 'character');
  });
}

/** Coser 资料：X 官方 API / fxtwitter；只有名字时先用搜索引擎找账号 */
export async function enrichCoserInfo(name: string): Promise<EnrichedCoser> {
  const input = name.trim();
  if (!input) throw new EnrichError('Coser 名称为空', 'x');

  return cached(`enrich:coser:${input}`, TTL, async () =>
    localizeImages(await enrichCoser(input)),
  );
}
