import { fetchJson, nameContains, nameMatches, normalizeName, stripHtml } from './http';
import type { EnrichedCharacter, EnrichedWork } from './bangumi';

const ENDPOINT = 'https://graphql.anilist.co';

interface AlCharacter {
  id?: number;
  name?: { full?: string; native?: string };
  image?: { large?: string };
  description?: string;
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
        name { full native }
        image { large }
        description
      }
    }
  }
}`;

const CHARACTER_QUERY = `
query($name: String) {
  Character(search: $name) {
    id
    name { full native }
    image { large }
    description
  }
}`;

const WORK_QUERY = `
query($work: String) {
  Media(search: $work, type: ANIME) {
    title { romaji native english }
    description
    coverImage { extraLarge large }
    bannerImage
  }
}`;

function toResult(node: AlCharacter, work: string): EnrichedCharacter {
  const avatar = node.image?.large ?? '';
  return {
    source: 'anilist',
    name: node.name?.native || node.name?.full || '',
    description: stripHtml(node.description),
    avatar,
    // AniList 角色没有背景图，用角色大图兜底
    background: avatar,
    work,
  };
}

/**
 * AniList 角色补全：先按作品找 Media 的角色列表，找不到再按角色名单独搜。
 * 两处都含中/英/日文名，匹配时优先原生名。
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
        (node) => nameMatches(node.name?.native, needle) || nameMatches(node.name?.full, needle),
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
  return toResult(match, workName);
}

interface AlMediaDetailResponse {
  data?: {
    Media?: {
      title?: { romaji?: string; native?: string; english?: string };
      description?: string;
      coverImage?: { extraLarge?: string; large?: string };
      bannerImage?: string;
    };
  };
}

/**
 * AniList 作品补全：按作品名搜 ANIME Media，取标题 / 简介 / 封面 / 横幅。
 * 拿不到时返回 null。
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
    description: stripHtml(media.description),
    cover,
    avatar: cover,
    // AniList 的 bannerImage 是横向横幅，正好当背景图；没有就用封面兜底
    background: media.bannerImage || cover,
  };
}
