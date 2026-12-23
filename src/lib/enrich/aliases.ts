import { mergeAliases } from '../aliases';
import { cached } from '../cache';
import { enrichCharacterFromBangumi, enrichWorkFromBangumi } from './bangumi';
import { fetchJson, normalizeName } from './http';
import { gameAliases } from './game-rosters';

interface WikiPage {
  title: string;
  other_names?: string[];
  tag?: { category: number };
}

const tag = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '_');
const TTL = 86400;

async function wiki(name: string, workTag = '') {
  return cached(`danbooru:wiki:${workTag}:${name}`, TTL, async () => {
    if (!name || /[*?]/.test(name)) return null;
    const title = tag(name) + (workTag ? `_(${workTag})` : '');
    for (const field of ['other_names_match', 'title']) {
      const params = new URLSearchParams({
        [`search[${field}]`]: field === 'title' ? title : name,
        'search[is_deleted]': 'false', only: 'title,other_names,tag[category]', limit: '30',
      });
      const pages = await fetchJson<WikiPage[]>(`https://danbooru.donmai.us/wiki_pages.json?${params}`,
        { headers: { 'User-Agent': 'CosFan/1.0 (admin alias lookup)' } },
        { source: 'danbooru', timeoutMs: 4000 });
      const matches = pages.filter(p => p.tag?.category === (workTag ? 4 : 3)
        && (!workTag || p.title.endsWith(`_(${workTag})`))
        && (p.title === title || p.other_names?.some(n => tag(n) === tag(name))));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) return null;
    }
    return null;
  });
}

export async function danbooruNames(name: string, work?: string): Promise<string[]> {
  const parent = work ? await wiki(work) : null;
  if (work && !parent) return [];
  const page = await wiki(name, parent?.title);
  if (!page) return [];
  return wikiNames(page, name, !!work);
}

/** Wiki 可能混入活动、配对标签。角色仅保留主标签、带作品限定的译名和可核实的简称。 */
export function wikiNames(page: WikiPage, name: string, character: boolean) {
  const english = page.title.replace(/_\([^)]+\)$/, '').replaceAll('_', ' ');
  const names = [english];
  for (const raw of page.other_names ?? []) {
    if (/fanart|同人|プラス|イラスト|イラコン|夢|twt|(?:bl|oc)$|[#@ꓸ]/i.test(raw)) continue;
    const short = raw.replace(/[（(][^()（）]+[）)]$/, '').trim();
    if (short.length < 2 || /^\d+$/.test(short)) continue;
    if (character && raw === short && !name.endsWith(short)
      && !tag(short).split('_').includes(tag(english))) continue;
    names.push(short);
  }
  return names;
}

/** 批量任务只处理本地已有记录，不下载头像、封面，也不批量抓取 AniList。 */
export async function lookupAliases(name: string, work?: string) {
  return cached(`alias-lookup:${JSON.stringify([work, name])}`, TTL, async () => {
    const [bgm, wiki] = await Promise.allSettled([
      work ? enrichCharacterFromBangumi(work, name) : enrichWorkFromBangumi(name),
      danbooruNames(name, work),
    ]);
    const local = work ? [] : gameAliases(name);
    if (!local.length && bgm.status === 'rejected' && wiki.status === 'rejected') throw wiki.reason;
    const entry = bgm.status === 'fulfilled' ? bgm.value : null;
    const names = entry ? [entry.name, ...(entry.aliases ?? [])] : [];
    const exact = names.some(n => normalizeName(n) === normalizeName(name))
      && (!work || (entry && 'work' in entry && normalizeName(entry.work) === normalizeName(work)));
    return mergeAliases(name, local, exact ? names : [], wiki.status === 'fulfilled' ? wiki.value : []);
  });
}
