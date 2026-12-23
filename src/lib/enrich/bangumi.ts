import { env } from '../env';
import {
  EnrichError,
  fetchJson,
  nameContains,
  nameMatches,
  normalizeName,
  stripHtml,
} from './http';

/**
 * Bangumi（番组计划）—— ACG 百科，条目分 书籍 / 动画 / 音乐 / 游戏 / 三次元。
 *
 * 作品与角色都以它为第一数据源：不能只查动画（type=2），否则原神、崩坏、
 * 蔚蓝档案这类游戏作品与游戏角色会直接查不到。搜索时同时查
 * 书籍(1) / 动画(2) / 游戏(4) / 三次元(6)，同名条目按「完整度 → 类型优先级」排序，
 * 逐个候选尝试，直到拿到资料或匹配到角色。
 */
const BASE = 'https://api.bgm.tv';

/** 收录的作品类型：书籍(1) / 动画(2) / 游戏(4) / 三次元(6) */
const SEARCH_TYPES = [1, 2, 4, 6];

/**
 * 同名条目跨类型时的优先级：动画 > 游戏 > 书籍 > 三次元。
 * 「进击的巨人」这类同名动画/游戏/漫画都有条目的作品，角色列表以动画条目最准；
 * 而「原神」这类同名动画还是空壳（无简介/无角色）时，会由上面的完整度先让游戏条目胜出。
 */
const TYPE_PRIORITY: Record<number, number> = { 2: 0, 4: 1, 1: 2, 6: 3 };

/** 单个查询最多尝试几个候选条目（角色需要逐条查角色列表，限制次数避免拖慢） */
const MAX_SUBJECT_TRIES = 4;

interface BgmImageSet {
  large?: string;
  common?: string;
  medium?: string;
  small?: string;
  grid?: string;
}

interface BgmSubject {
  infobox?: BgmInfoboxEntry[];
  id?: number;
  type?: number;
  name?: string;
  name_cn?: string;
  summary?: string;
  platform?: string;
  images?: BgmImageSet;
}

/** Bangumi 角色搜索带 infobox（内含「简体中文名」/「别名」），可用于匹配用户输入的中文译名 */
interface BgmInfoboxEntry {
  key?: string;
  value?: unknown;
}

interface BgmCharacter {
  id?: number;
  name?: string;
  name_cn?: string;
  relation?: string;
  summary?: string;
  images?: BgmImageSet;
  infobox?: BgmInfoboxEntry[];
}

export interface EnrichedCharacter {
  source: 'bangumi' | 'anilist' | 'danbooru' | 'game-roster';
  aliases?: string[];
  name: string;
  description: string;
  avatar: string;
  background: string;
  work: string;
}

export interface EnrichedWork {
  source: 'bangumi' | 'anilist' | 'danbooru';
  aliases?: string[];
  name: string;
  description: string;
  cover: string;
  avatar: string;
  background: string;
}

function headers(extra?: HeadersInit): Record<string, string> {
  return {
    'User-Agent': env.enrich.bangumiUserAgent,
    ...((extra as Record<string, string> | undefined) ?? {}),
  };
}

async function api<T>(path: string, init: RequestInit = {}, timeoutMs = 6000): Promise<T> {
  return fetchJson<T>(`${BASE}${path}`, { ...init, headers: headers(init.headers) }, {
    timeoutMs,
    source: 'bangumi',
  });
}

function profileImage(...sources: Array<{ images?: BgmImageSet } | undefined>): string {
  for (const source of sources) {
    const image = source?.images;
    const url = image?.large || image?.common || image?.medium || image?.small || image?.grid || '';
    if (url) return url.startsWith('//') ? 'https:' + url : url;
  }
  return '';
}

function subjectSummary(...sources: Array<BgmSubject | undefined>): string {
  for (const source of sources) {
    const text = stripHtml(source?.summary);
    if (text) return text;
  }
  return '';
}

/**
 * 搜索条目并按匹配质量排序：
 *   1. 名称完全一致（name 或 name_cn，忽略空格/大小写）优先于部分包含；
 *   2. 搜索结果自带 summary + 封面的优先（如「原神」的游戏条目 vs 同名的空壳动画条目）；
 *   3. 同名时按类型优先级：动画 > 游戏 > 书籍 > 三次元。
 *
 * Bangumi 的搜索是模糊匹配，关键词再离谱也会返回一堆无关条目，所以必须先做名称校验。
 */
function rankSubjects(list: BgmSubject[], work: string): BgmSubject[] {
  const needle = normalizeName(work);
  if (!needle) return [];

  const scored: Array<{ item: BgmSubject; exact: number; complete: number; type: number }> = [];
  const seen = new Set<number>();

  for (const item of list) {
    if (!item?.id || seen.has(item.id)) continue;
    const exactName = nameMatches(item.name, needle) || nameMatches(item.name_cn, needle);
    const contains = nameContains(item.name, needle) || nameContains(item.name_cn, needle);
    if (!exactName && !contains) continue;

    seen.add(item.id);
    scored.push({
      item,
      exact: exactName ? 0 : 1,
      complete: item.summary?.trim() && profileImage(item) ? 0 : 1,
      type: TYPE_PRIORITY[Number(item.type)] ?? 9,
    });
  }

  scored.sort((a, b) => a.exact - b.exact || a.complete - b.complete || a.type - b.type);
  return scored.map((entry) => entry.item);
}

/** 按作品名在 Bangumi 百科里搜条目，返回按匹配质量排序的候选（可能为空） */
async function findSubjects(work: string): Promise<BgmSubject[]> {
  const payload = await api<{ data?: BgmSubject[] }>(
    '/v0/search/subjects?limit=20',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword: work, filter: { type: SEARCH_TYPES } }),
    },
    6000,
  );

  const list = payload.data;
  if (!Array.isArray(list) || list.length === 0) return [];
  return rankSubjects(list, work);
}

/**
 * 作品补全：在百科候选里挑资料最完整的一条（动画 / 游戏 / 书籍 / 三次元皆可）。
 * 详情接口比搜索结果更全，但搜索结果本身也带 summary / images，详情失败时可直接兜底。
 */
export async function enrichWorkFromBangumi(work: string): Promise<EnrichedWork | null> {
  const workName = work.trim();
  if (!workName) return null;

  const candidates = await findSubjects(workName);

  for (const subject of candidates.slice(0, MAX_SUBJECT_TRIES)) {
    if (!subject.id) continue;

    let detail: BgmSubject = subject;
    try {
      detail = await api<BgmSubject>(`/v0/subjects/${encodeURIComponent(String(subject.id))}`);
    } catch {
      /* 详情失败时退回搜索结果（名称/简介/封面仍可用） */
    }

    const cover = profileImage(detail, subject);
    const description = subjectSummary(detail, subject);
    if (!description && !cover) continue;

    const name =
      detail.name_cn || detail.name || subject.name_cn || subject.name || workName;

    return {
      source: 'bangumi',
      name,
      aliases: [...entryNames(subject), ...entryNames(detail)],
      description,
      cover,
      // 作品没有角色那种头像/背景区分：头像用封面，背景也先用封面兜底，
      // 避免后台三个图片字段里两个空着还要手动补
      avatar: cover,
      background: cover,
    };
  }

  return null;
}

/** 关键字搜索角色（Bangumi 会索引角色简中名与别名，如「砂狼白子」→「砂狼シロコ」） */
async function searchCharacters(keyword: string): Promise<BgmCharacter[]> {
  const payload = await api<{ data?: BgmCharacter[] }>(
    '/v0/search/characters?limit=10',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword }),
    },
    6000,
  );
  return Array.isArray(payload.data) ? payload.data : [];
}

/** 角色的全部可用名字：name / name_cn / infobox 里的简体中文名与别名 */
function entryNames(item: BgmCharacter): string[] {
  const names: string[] = [];
  if (item.name) names.push(item.name);
  if (item.name_cn) names.push(item.name_cn);

  for (const entry of item.infobox ?? []) {
    const key = String(entry.key ?? '').trim();
    if (key !== '简体中文名' && key !== '中文名' && key !== '别名') continue;
    const value = entry.value;
    if (typeof value === 'string') {
      names.push(value);
    } else if (Array.isArray(value)) {
      for (const sub of value) {
        if (sub && typeof sub === 'object' && 'v' in sub) {
          names.push(String((sub as { v?: unknown }).v ?? ''));
        }
      }
    }
  }

  return names.filter(Boolean);
}

/** infobox 里的简体中文名（角色列表/详情常只有日文名，简中名放在 infobox） */
function chineseInfoboxName(item: BgmCharacter | undefined): string {
  const entry = (item?.infobox ?? []).find((field) => field.key === '简体中文名');
  return typeof entry?.value === 'string' ? entry.value.trim() : '';
}

/** 游戏里的配角可能是 NPC。没有可操作名单时，不根据剧情关系猜测。 */
export async function bangumiCast(work: string) {
  const needle = normalizeName(work);
  const subject = (await findSubjects(work)).find(item =>
    nameMatches(item.name, needle) || nameMatches(item.name_cn, needle));
  if (!subject?.id) return null;
  if (subject.type === 4) return [];
  const list = await api<BgmCharacter[]>(`/v0/subjects/${subject.id}/characters`);
  const cast = list.filter(item => (item.relation === '主角' || item.relation === '配角') && item.id && item.name);
  // 限制详情请求，长角色列表的其余条目直接用作品角色表里的名字和图片。
  const result = [];
  for (let index = 0; index < cast.length; index += 3) {
    const chunk = await Promise.all(cast.slice(index, index + 3).map(async item => {
      const detail = index >= 9 || item.name_cn ? item : await api<BgmCharacter>(`/v0/characters/${item.id}`, {}, 3000).catch(() => item);
      return {
        name: detail.name_cn || chineseInfoboxName(detail) || item.name_cn || item.name || '',
        aliases: [...entryNames(item), ...entryNames(detail)],
        avatar: profileImage(detail, item),
      };
    }));
    result.push(...chunk);
  }
  return result;
}

/**
 * 角色补全：按作品名找到百科条目（可能是游戏也可能是动画），
 * 逐条查角色列表直到匹配到角色名，再取角色详情拿简介。
 *
 * 列表里的 name_cn 经常为空（如蔚蓝档案的「砂狼シロコ」），用户输入中文名时
 * 再走一次角色搜索（索引了简中名/别名），并与作品角色列表求交集校验归属，
 * 避免抓到其他作品里的同名角色。匹配不到就返回 null，交给 AniList 兜底。
 */
export async function enrichCharacterFromBangumi(
  work: string,
  character: string,
): Promise<EnrichedCharacter | null> {
  const workName = work.trim();
  const characterName = character.trim();
  if (!workName || !characterName) return null;

  const candidates = await findSubjects(workName);
  if (candidates.length === 0) return null;

  const needle = normalizeName(characterName);

  const toResult = async (
    match: BgmCharacter,
    subject: BgmSubject,
  ): Promise<EnrichedCharacter> => {
    // 列表接口没有简介，详情接口才有；详情失败时退回列表数据
    let detail: BgmCharacter = match;
    try {
      detail = await api<BgmCharacter>(
        `/v0/characters/${encodeURIComponent(String(match.id))}`,
      );
    } catch {
      /* 详情拿不到不影响头像/名称 */
    }

    const avatar = profileImage(detail, match);
    const name =
      detail.name_cn ||
      chineseInfoboxName(detail) ||
      chineseInfoboxName(match) ||
      detail.name ||
      match.name_cn ||
      match.name ||
      characterName;

    return {
      source: 'bangumi',
      name,
      aliases: [...entryNames(match), ...entryNames(detail)],
      description: stripHtml(detail.summary || match.summary),
      avatar,
      // Bangumi 角色没有独立背景图，用角色大图兜底
      background: avatar,
      work: subject.name_cn || subject.name || workName,
    };
  };

  /** 已经查过角色列表的候选条目（供中文名兜底时校验角色归属） */
  const viewed: Array<{ subject: BgmSubject; list: BgmCharacter[] }> = [];

  for (const subject of candidates.slice(0, MAX_SUBJECT_TRIES)) {
    if (!subject.id) continue;

    let list: BgmCharacter[];
    try {
      list = await api<BgmCharacter[]>(
        `/v0/subjects/${encodeURIComponent(String(subject.id))}/characters`,
      );
    } catch {
      /* 该条目查不到角色列表：换下一个候选 */
      continue;
    }
    if (!Array.isArray(list) || list.length === 0) continue;

    viewed.push({ subject, list });

    const exact = list.find(
      (item) => nameMatches(item.name, needle) || nameMatches(item.name_cn, needle),
    );
    const partial = list.find(
      (item) => nameContains(item.name, needle) || nameContains(item.name_cn, needle),
    );
    const match = exact ?? partial;
    if (match?.id) return toResult(match, subject);
  }

  // 本地角色列表没匹配到：可能是条目里只有日文名（name_cn 为空）。
  // 必须至少有一个可用角色列表才能校验归属，否则不做全局搜索，宁可返回 null。
  if (viewed.length === 0) return null;

  let searched: BgmCharacter[];
  try {
    searched = await searchCharacters(characterName);
  } catch {
    return null;
  }
  if (searched.length === 0) return null;

  // 先精确匹配名字/简中名/别名，再包含匹配（搜索本身是模糊的）
  const ordered = [
    ...searched.filter((item) => entryNames(item).some((name) => nameMatches(name, needle))),
    ...searched.filter(
      (item) =>
        !entryNames(item).some((name) => nameMatches(name, needle)) &&
        entryNames(item).some((name) => nameContains(name, needle)),
    ),
  ];

  for (const entry of ordered) {
    if (!entry.id) continue;
    const owner = viewed.find(({ list }) => list.some((item) => item.id === entry.id));
    if (!owner) continue; // 不属于这个作品的任何候选条目 → 同名不同人，拒绝
    const listed = owner.list.find(item => item.id === entry.id);
    return toResult({
      ...entry, images: profileImage(entry) ? entry.images : listed?.images,
    }, owner.subject);
  }

  return null;
}

export { EnrichError };
