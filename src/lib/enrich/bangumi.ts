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

/** 按作品名找第一个动画条目 */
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
  return payload.data?.[0] ?? null;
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
