import { env } from '../env';
import {
  EnrichError,
  fetchJson,
  nameContains,
  nameMatches,
  normalizeName,
  stripHtml,
} from './http';

const BASE = 'https://api.bgm.tv';

interface BgmSubject {
  id?: number;
  name?: string;
  name_cn?: string;
}

interface BgmCharacter {
  id?: number;
  name?: string;
  name_cn?: string;
  relation?: string;
  summary?: string;
  images?: { large?: string; medium?: string; small?: string };
}

export interface EnrichedCharacter {
  source: 'bangumi' | 'anilist';
  name: string;
  description: string;
  avatar: string;
  background: string;
  work: string;
}

export interface EnrichedWork {
  source: 'bangumi' | 'anilist';
  name: string;
  description: string;
  cover: string;
  avatar: string;
  background: string;
}

interface BgmSubjectDetail extends BgmSubject {
  summary?: string;
  images?: { large?: string; common?: string; medium?: string; grid?: string };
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

/**
 * 按作品名找动画条目。
 *
 * Bangumi 的搜索是模糊匹配——传一个完全不存在的关键词（甚至乱码）也会返回
 * 上百条结果，直接取 data[0] 会拿到毫不相关的作品。所以这里对候选逐条做
 * 名称校验：先找完全相同的，再找互相包含的（「进击的巨人」↔「进击的巨人 最终季」），
 * 都不匹配就视为没搜到，交给 AniList。
 */
async function findSubject(work: string): Promise<BgmSubject | null> {
  const payload = await api<{ data?: BgmSubject[] }>(
    '/v0/search/subjects',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword: work, filter: { type: [2] } }),
    },
    6000,
  );

  const list = payload.data;
  if (!Array.isArray(list) || list.length === 0) return null;

  const needle = normalizeName(work);
  if (!needle) return null;

  const exact = list.find(
    (item) => nameMatches(item.name, needle) || nameMatches(item.name_cn, needle),
  );
  if (exact) return exact;

  const partial = list.find(
    (item) => nameContains(item.name, needle) || nameContains(item.name_cn, needle),
  );
  return partial ?? null;
}

/**
 * Bangumi 作品（条目）补全：搜索 → 取详情拿简介与封面。
 * 只接受动画条目（type=2），搜不到返回 null 交给 AniList。
 */
export async function enrichWorkFromBangumi(work: string): Promise<EnrichedWork | null> {
  const workName = work.trim();
  if (!workName) return null;

  const subject = await findSubject(workName);
  if (!subject?.id) return null;

  // 搜索结果里没有简介与图片，详情接口才有
  let detail: BgmSubjectDetail = subject;
  try {
    detail = await api<BgmSubjectDetail>(`/v0/subjects/${encodeURIComponent(String(subject.id))}`);
  } catch {
    /* 详情失败时退回搜索结果的名称 */
  }

  const name = detail.name_cn || detail.name || subject.name_cn || subject.name || workName;
  const cover = detail.images?.large || detail.images?.common || detail.images?.medium || '';

  return {
    source: 'bangumi',
    name,
    description: stripHtml(detail.summary),
    cover,
    // 作品没有角色那种头像/背景区分：头像用封面，背景也先用封面兜底，
    // 避免后台三个图片字段里两个空着还要手动补
    avatar: cover,
    background: cover,
  };
}

/**
 * Bangumi 角色补全：作品名 → 条目 → 角色列表 → 角色详情。
 * 匹配不到就返回 null，交给 AniList 兜底。
 */
export async function enrichCharacterFromBangumi(
  work: string,
  character: string,
): Promise<EnrichedCharacter | null> {
  const workName = work.trim();
  const characterName = character.trim();
  if (!workName || !characterName) return null;

  const subject = await findSubject(workName);
  if (!subject?.id) return null;

  const list = await api<BgmCharacter[]>(
    `/v0/subjects/${encodeURIComponent(String(subject.id))}/characters`,
  );
  if (!Array.isArray(list) || list.length === 0) return null;

  const needle = normalizeName(characterName);
  const exact = list.find(
    (item) => nameMatches(item.name, needle) || nameMatches(item.name_cn, needle),
  );
  const partial = list.find(
    (item) => nameContains(item.name, needle) || nameContains(item.name_cn, needle),
  );
  const match = exact ?? partial;
  if (!match?.id) return null;

  // 列表接口没有简介，详情接口才有；详情失败时退回列表数据
  let detail: BgmCharacter = match;
  try {
    detail = await api<BgmCharacter>(`/v0/characters/${encodeURIComponent(String(match.id))}`);
  } catch {
    /* 详情拿不到不影响头像/名称 */
  }

  const avatar = detail.images?.large || match.images?.large || '';
  const name = detail.name_cn || detail.name || match.name_cn || match.name || characterName;

  return {
    source: 'bangumi',
    name,
    description: stripHtml(detail.summary || match.summary),
    avatar,
    // Bangumi 角色没有独立背景图，用角色大图兜底
    background: avatar,
    work: subject.name_cn || subject.name || workName,
  };
}

export { EnrichError };
