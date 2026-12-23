import { gameFor, gameRoster } from './game-rosters';
import { mergeAliases } from '../aliases';
import { cached } from '../cache';
import { aniListCast } from './anilist';
import { bangumiCast } from './bangumi';
import { normalizeName } from './http';

export async function workCast(name: string) {
  try {
    const game = gameFor(name);
    return await cached(`work-cast:v2:${game ?? name}`, 86400, async () => {
      const list = game ? await gameRoster(game)
        : await bangumiCast(name).catch(() => null) ?? await aniListCast(name);
      const cast = new Map<string, { name: string; aliases: string; avatar?: string }>();
      for (const person of list) {
        const key = normalizeName(person.name);
        if (!key || person.name.length > 120 || /\bNPC\b|路人|群众演员|モブキャラクター/i.test(person.name)) continue;
        const existing = cast.get(key);
        cast.set(key, {
          name: person.name,
          aliases: mergeAliases(person.name, existing?.aliases, person.aliases),
          avatar: existing?.avatar || person.avatar,
        });
      }
      return [...cast.values()];
    });
  } catch (error) {
    console.warn('[work-cast] 角色查询失败，继续创建作品', error);
    return [];
  }
}
