import { gameFor, gameRoster } from './game-rosters';
import { mergeAliases } from '../aliases';
import { cached } from '../cache';
import { aniListCast } from './anilist';
import { bangumiCast } from './bangumi';
import { normalizeName } from './http';

type CastMember = { name: string; aliases: string; avatar?: string; background?: string };

/** Only match within one work. An ambiguous alias must never pick a random portrait. */
export function matchCast(cast: CastMember[], name: string, aliases: string[] = []) {
  const primary = normalizeName(name);
  const direct = cast.find(person => normalizeName(person.name) === primary);
  if (direct) return direct;
  const keys = new Set([primary, ...aliases.map(normalizeName)].filter(Boolean));
  const matches = cast.filter(person => [person.name, ...person.aliases.split('\n')]
    .some(alias => keys.has(normalizeName(alias))));
  return matches.length === 1 ? matches[0] : undefined;
}

export async function workCast(name: string) {
  try {
    const game = gameFor(name);
    return await cached(`enrich:cast:v3:${game ?? name}`, 86400, async () => {
      const bangumi = game ? null : await bangumiCast(name).catch(() => null);
      const list = game ? await gameRoster(game) : bangumi ?? await aniListCast(name);
      const cast = new Map<string, CastMember>();
      for (const person of list) {
        const key = normalizeName(person.name);
        if (!key || person.name.length > 120 || /\bNPC\b|路人|群众演员|モブキャラクター/i.test(person.name)) continue;
        const existing = cast.get(key);
        cast.set(key, {
          name: person.name,
          aliases: mergeAliases(person.name, existing?.aliases, person.aliases),
          avatar: existing?.avatar || person.avatar,
          background: existing?.background || ('background' in person ? person.background : undefined),
        });
      }
      const members = [...cast.values()];
      const fallback = bangumi && members.some(person => !person.avatar && !person.background)
        ? (await aniListCast(name).catch(() => [])).map(person => ({
            ...person, aliases: mergeAliases(person.name, person.aliases),
          }))
        : [];
      return members.map(person => {
        const avatar = person.avatar || person.background ||
          matchCast(fallback, person.name, person.aliases.split('\n'))?.avatar || undefined;
        return { ...person, avatar, background: person.background || avatar };
      });
    });
  } catch (error) {
    console.warn('[work-cast] 角色查询失败，继续创建作品', error);
    return [];
  }
}
