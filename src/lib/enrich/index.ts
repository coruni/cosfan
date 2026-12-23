import { danbooruNames } from './aliases';
import { mergeAliases } from '../aliases';
import { cached } from '../cache';
import { enrichCharacterFromAniList, enrichWorkFromAniList } from './anilist';
import {
  enrichCharacterFromBangumi,
  enrichWorkFromBangumi,
  type EnrichedCharacter,
  type EnrichedWork,
} from './bangumi';
import { enrichCoser, type EnrichedCoser } from './coser';
import { EnrichError } from './http';
import { localizeRemoteImage } from '../storage/remote';
import { gameFor } from './game-rosters';
import { matchCast, workCast } from './work-cast';

export type { EnrichedCharacter, EnrichedCoser, EnrichedWork };
export { EnrichError };

const TTL = 24 * 60 * 60;

/** Bangumi 优先但最多等这么久，超时就先用 AniList 的结果 */
const BANGUMI_GRACE_MS = 3000;

/**
 * 后台点「自动获取资料」时用户就在等这个响应，外部图床慢会让按钮转十几秒。
 * 这里给图片下载 6 秒上限：下不下来就保留原始外链（页面照样能显示），
 * 比让整次请求卡 12 秒更划算。
 */
const IMAGE_TIMEOUT_MS = 6000;

/** 把外部图片（头像 / 背景）落到站点本地 uploads 或多 S3，返回站内 URL */
async function localizeImages<T extends { avatar: string; background: string }>(
  result: T,
): Promise<T> {
  const [avatar, background] = await Promise.all([
    localizeRemoteImage(result.avatar, { timeoutMs: IMAGE_TIMEOUT_MS }),
    localizeRemoteImage(result.background, { timeoutMs: IMAGE_TIMEOUT_MS }),
  ]);
  return { ...result, avatar, background };
}

/**
 * 作品版：cover / avatar / background 三个图字段一次并行落库。
 * 三者常指向同一张图，remote.ts 的 inflight 去重会合并成一次下载。
 */
async function localizeWorkImages(work: EnrichedWork): Promise<EnrichedWork> {
  const [avatar, background, cover] = await Promise.all([
    localizeRemoteImage(work.avatar, { timeoutMs: IMAGE_TIMEOUT_MS }),
    localizeRemoteImage(work.background, { timeoutMs: IMAGE_TIMEOUT_MS }),
    localizeRemoteImage(work.cover, { timeoutMs: IMAGE_TIMEOUT_MS }),
  ]);
  return { ...work, avatar, background, cover };
}

/** 关键字段是否齐全。Bangumi 的未定档条目 summary 常为空，这种才需要另一个源来补 */
function isWorkComplete(work: EnrichedWork): boolean {
  return Boolean(work.description.trim() && work.cover);
}

/**
 * 用 secondary 填补 primary 的空字段（同名字段以 primary 为准）。
 * 只补简介与缺图，不覆盖已有内容——两个源的标题写法可能不同，但已填的不该被改掉。
 */
function mergeWork(primary: EnrichedWork, secondary: EnrichedWork | null): EnrichedWork {
  if (!secondary) return primary;
  return {
    ...primary,
    description: primary.description.trim() || secondary.description.trim(),
    cover: primary.cover || secondary.cover,
    avatar: primary.avatar || secondary.avatar,
    background: primary.background || secondary.background,
  };
}

/** 角色版的字段互补，规则与作品一致 */
function mergeCharacter(
  primary: EnrichedCharacter,
  secondary: EnrichedCharacter | null,
): EnrichedCharacter {
  if (!secondary) return primary;
  return {
    ...primary,
    description: primary.description.trim() || secondary.description.trim(),
    avatar: primary.avatar || secondary.avatar,
    background: primary.background || secondary.background,
    work: primary.work || secondary.work,
  };
}

/**
 * 角色资料：Bangumi 百科优先（动画 / 游戏 / 书籍 / 三次元，中文名/简介更完整），
 * 失败或没匹配到再用 AniList 兜底（AniList 只有动画/漫画，游戏角色只能靠 Bangumi）。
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

  const key = `enrich:v3:character:${JSON.stringify([workName, characterName])}`;
  return cached(key, TTL, async () => {
    // 两边并发：Bangumi 优先，但最多等 3 秒，避免网络不通时拖慢整次查询
    const wiki = danbooruNames(characterName, workName).catch(() => []);
    const roster = gameFor(workName) ? workCast(workName) : [];
    const bangumiPromise = enrichCharacterFromBangumi(workName, characterName).catch(() => null);
    const anilistPromise = enrichCharacterFromAniList(workName, characterName).catch(() => null);

    const bangumi = await Promise.race([
      bangumiPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), BANGUMI_GRACE_MS)),
    ]);
    const first = bangumi ?? (await anilistPromise) ?? (await bangumiPromise);
    const names = await wiki;
    const player = matchCast(await roster, characterName, names);
    if (!first && !player && !names.length) {
      throw new EnrichError(
        'Danbooru / Bangumi 百科 / AniList 都没有找到匹配角色（Bangumi 支持动画 / 游戏 / 书籍 / 三次元）',
        'character',
      );
    }

    let found: EnrichedCharacter = first ?? {
      source: player ? 'game-roster' : 'danbooru', name: player?.name ?? characterName,
      avatar: '', background: '', description: '', work: workName,
    };
    if (first && (!first.description.trim() || !first.avatar || !first.background)) {
      const other = first.source === 'bangumi' ? await anilistPromise : await bangumiPromise;
      found = mergeCharacter(first, other);
    }
    const avatar = player?.avatar || found.avatar || found.background;
    found = {
      ...found,
      avatar,
      background: player?.background || found.background || avatar,
      aliases: mergeAliases(characterName, found.name, found.aliases, player?.name, player?.aliases, names)
        .split('\n').filter(Boolean),
    };
    return localizeImages(found);
  });
}

/**
 * 作品资料：与角色同一套策略——Bangumi 百科优先（动画 / 游戏 / 书籍 / 三次元，
 * 中文译名/简介更完整），AniList 只作动画兜底。同名条目跨类型时由 Bangumi 模块
 * 按完整度与「游戏 > 动画 > 书籍 > 三次元」排序挑最合适的一条。
 * 后台「作品管理」的图片字段是 cover / avatar / background 三个，所以除了
 * avatar/background 还要把 cover 也一起落库。
 */
export async function enrichWorkInfo(work: string): Promise<EnrichedWork> {
  const workName = work.trim();
  if (!workName) throw new EnrichError('作品名称为空', 'work');

  return cached(`enrich:v2:work:${workName}`, TTL, async () => {
    const wiki = danbooruNames(workName).catch(() => []);
    const bangumiPromise = enrichWorkFromBangumi(workName).catch(() => null);
    const anilistPromise = enrichWorkFromAniList(workName).catch(() => null);

    // Bangumi 优先，但只等 BANGUMI_GRACE_MS，避免它慢/不通时把整次请求拖到 6 秒
    const bangumi = await Promise.race([
      bangumiPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), BANGUMI_GRACE_MS)),
    ]);

    /** 先到手的那个；都没有就再等 Bangumi（它可能只是慢） */
    const first = bangumi ?? (await anilistPromise) ?? (await bangumiPromise);
    const names = await wiki;
    if (!first && names.length) {
      return { source: 'danbooru' as const, name: workName, aliases: names,
        avatar: '', background: '', description: '', cover: '' };
    }
    if (!first) {
      throw new EnrichError(
        'Danbooru / Bangumi 百科 / AniList 都没有找到匹配作品（Bangumi 支持动画 / 游戏 / 书籍 / 三次元）',
        'work',
      );
    }

    // 先到的源可能缺简介（Bangumi 未定档条目的 summary 常为空），用另一个源补空字段
    let found = first;
    if (!isWorkComplete(first)) {
      const other = first.source === 'bangumi' ? await anilistPromise : await bangumiPromise;
      found = mergeWork(first, other);
    }

    found = { ...found, aliases: mergeAliases(workName, found.name, found.aliases, names).split('\n').filter(Boolean) };
    return localizeWorkImages(found);
  });
}

/** Coser 资料：仅从 X（官方 API / fxtwitter）与微博获取，不使用搜索引擎 */
export async function enrichCoserInfo(name: string): Promise<EnrichedCoser> {
  const input = name.trim();
  if (!input) throw new EnrichError('Coser 名称为空', 'x');

  return cached(`enrich:coser:${input}`, TTL, async () =>
    localizeImages(await enrichCoser(input)),
  );
}
