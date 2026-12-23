import { fetchJson, nameContains, nameMatches, normalizeName, stripHtml } from './http';
import type { EnrichedCharacter, EnrichedWork } from './bangumi';

const ENDPOINT = 'https://graphql.anilist.co';

interface AlCharacter {
  id?: number;
  name?: { full?: string; native?: string; alternative?: string[] };
  image?: { large?: string; medium?: string };
  description?: string;
  media?: { nodes?: Array<{ title?: { romaji?: string; native?: string; english?: string } }> };
}

interface AlMediaResponse {
  data?: {
    Media?: {
      id?: number;
      title?: { romaji?: string; native?: string };
      characters?: { nodes?: AlCharacter[] };
    };
  };
}

interface AlCharacterResponse {
  data?: { Character?: AlCharacter };
}

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  return fetchJson<T>(
    ENDPOINT,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    },
    { timeoutMs: 8000, source: 'anilist' },
  );
}

const MEDIA_QUERY = `
query($work: String) {
  Media(search: $work, type: ANIME) {
    id
    title { romaji native }
    characters(perPage: 25, sort: [ROLE, RELEVANCE]) {
      nodes {
        id
        name { full native alternative }
        image { large medium }
        description
      }
    }
  }
}`;

const CHARACTER_QUERY = `
query($name: String) {
  Character(search: $name) {
    id
    name { full native alternative }
    image { large medium }
    description
    media(perPage: 10) {
      nodes { title { romaji native english } }
    }
  }
}`;

const WORK_QUERY = `
query($work: String) {
  Media(search: $work, type: ANIME) {
    title { romaji native english }
    synonyms
    description
    coverImage { extraLarge large }
    bannerImage
  }
}`;

export async function aniListCast(work: string) {
  const payload = await graphql<{ data?: { Media?: {
    title?: Record<string, string>;
    synonyms?: string[];
    characters?: { edges?: Array<{ role: string; node: AlCharacter }> };
  } } }>(`query($work: String) {
    Media(search: $work, type: ANIME) {
      title { native romaji english }
      synonyms
      characters(perPage: 50, sort: [ROLE, RELEVANCE]) {
        edges { role node { name { full native alternative } image { large medium } } }
      }
    }
  }`, { work });
  const media = payload.data?.Media;
  if (!media || ![...Object.values(media.title ?? {}), ...(media.synonyms ?? [])]
    .some(n => nameMatches(n, normalizeName(work)))) return [];
  return (media.characters?.edges ?? []).filter(edge => (edge.role === 'MAIN' || edge.role === 'SUPPORTING') && edge.node)
    .map(edge => toResult(edge.node, work));
}

function toResult(node: AlCharacter, work: string): EnrichedCharacter {
  const avatar = node.image?.large || node.image?.medium || '';
  return {
    source: 'anilist',
    name: node.name?.native || node.name?.full || '',
    aliases: [node.name?.full ?? '', node.name?.native ?? '', ...(node.name?.alternative ?? [])],
    description: stripHtml(node.description),
    avatar,
    // AniList 角色没有背景图，用角色大图兜底
    background: avatar,
    work,
  };
}

/**
 * AniList 角色补全：先按作品找 Media 的角色列表，找不到再按角色名单独搜
 * （单独搜必须校验角色所属作品，避免张冠李戴）。
 * AniList 只收录动画/漫画，游戏作品与角色由 Bangumi 百科负责，这里只作动画侧兜底。
 */
export async function enrichCharacterFromAniList(
  work: string,
  character: string,
): Promise<EnrichedCharacter | null> {
  const workName = work.trim();
  const characterName = character.trim();
  if (!characterName) return null;
  const needle = normalizeName(characterName);

  if (workName) {
    try {
      const payload = await graphql<AlMediaResponse>(MEDIA_QUERY, { work: workName });
      const media = payload.data?.Media;
      const nodes = media?.characters?.nodes ?? [];
      const exact = nodes.find(
        (node) => nameMatches(node.name?.native, needle) || nameMatches(node.name?.full, needle) ||
          node.name?.alternative?.some(alias => nameMatches(alias, needle)),
      );
      const partial = nodes.find(
        (node) => nameContains(node.name?.native, needle) || nameContains(node.name?.full, needle),
      );
      const match = exact ?? partial;
      if (match) {
        return toResult(match, media?.title?.native || media?.title?.romaji || workName);
      }
    } catch {
      /* 作品查询失败时继续按角色名兜底 */
    }
  }

  const payload = await graphql<AlCharacterResponse>(CHARACTER_QUERY, { name: characterName });
  const match = payload.data?.Character;
  if (!match) return null;

  // 全局角色搜索必须确认该角色确实出自这个作品：
  // AniList 只收录动画/漫画，游戏角色查不到；不校验的话会抓到同名的动画角色，
  // 头像与简介直接串到别的作品上。宁可返回 null 也不返回错人。
  const workNeedle = normalizeName(workName);
  if (!workNeedle) return null;
  const belongsToWork = (match.media?.nodes ?? []).some((node) =>
    [node.title?.native, node.title?.romaji, node.title?.english].some(
      (title) => nameMatches(title, workNeedle) || nameContains(title, workNeedle),
    ),
  );
  if (!belongsToWork) return null;

  return toResult(match, workName);
}

interface AlMediaDetailResponse {
  data?: {
    Media?: {
      title?: { romaji?: string; native?: string; english?: string };
      description?: string;
      synonyms?: string[];
      coverImage?: { extraLarge?: string; large?: string };
      bannerImage?: string;
    };
  };
}

/**
 * AniList 作品补全：按作品名搜 ANIME Media，取标题 / 简介 / 封面 / 横幅。
 * AniList 只有动画/漫画，游戏作品由 Bangumi 百科负责；拿不到时返回 null。
 */
export async function enrichWorkFromAniList(work: string): Promise<EnrichedWork | null> {
  const workName = work.trim();
  if (!workName) return null;

  const payload = await graphql<AlMediaDetailResponse>(WORK_QUERY, { work: workName });
  const media = payload.data?.Media;
  if (!media) return null;

  const cover = media.coverImage?.extraLarge || media.coverImage?.large || '';
  return {
    source: 'anilist',
    // 与角色一致，优先原生标题（日文），其次罗马字 / 英文
    name: media.title?.native || media.title?.romaji || media.title?.english || workName,
    aliases: [...Object.values(media.title ?? {}), ...(media.synonyms ?? [])],
    description: stripHtml(media.description),
    cover,
    avatar: cover,
    // AniList 的 bannerImage 是横向横幅，正好当背景图；没有就用封面兜底
    background: media.bannerImage || cover,
  };
}
