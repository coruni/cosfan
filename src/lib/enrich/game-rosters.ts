import { fetchJson } from './http';

// 游戏里的剧情戏份和能否操作是两个独立属性，必须从玩家角色表取数。
const games = {
  genshin: ['原神', 'Genshin Impact', 'Genshin'],
  starrail: ['崩坏星穹铁道', '崩壞星穹鐵道', '星穹铁道', '星铁', '崩铁', 'HSR', 'Honkai Star Rail'],
  zzz: ['绝区零', '絕區零', 'Zenless Zone Zero', 'ZZZ'],
  bluearchive: ['蔚蓝档案', '碧蓝档案', '蔚藍檔案', '碧藍檔案', 'Blue Archive', 'ブルーアーカイブ', 'BA'],
  azurlane: ['碧蓝航线', '碧藍航線', 'Azur Lane', 'アズールレーン'],
  arknights: ['明日方舟', 'Arknights', 'アークナイツ'],
};

type Game = keyof typeof games;
const key = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[\s:_·-]/g, '');
export function gameFor(name: string) {
  return (Object.keys(games) as Game[]).find(game => games[game].some(n => key(n) === key(name)));
}

export function gameAliases(name: string) {
  const game = gameFor(name);
  return game ? games[game] : [];
}

const raw = 'https://raw.githubusercontent.com';
const enka = raw + '/EnkaNetwork/API-docs/master/store/';
const get = <T>(url: string) => fetchJson<T>(url, {}, { source: 'game-roster', timeoutMs: 12000 });
type Member = { name: string; aliases?: string[]; avatar?: string; background?: string };

export async function gameRoster(game: Game): Promise<Member[]> {
  if (game === 'genshin' || game === 'zzz') {
    const gi = game === 'genshin';
    const [players, names] = await Promise.all([
      get<Record<string, { NameTextMapHash?: number; Name?: string; SideIconName?: string; CircleIcon?: string; Image?: string }>>(
        enka + (gi ? 'characters.json' : 'zzz/avatars.json')),
      get<Record<string, Record<string, string>>>(enka + (gi ? 'loc.json' : 'zzz/locs.json')),
    ]);
    return Object.entries(players).flatMap(([id, player]) => {
      const hash = String(player.NameTextMapHash ?? player.Name);
      const name = names['zh-cn']?.[hash];
      if (!name || /试用|测试|\{/.test(name)) return [];
      const avatar = gi && player.SideIconName
        ? 'https://enka.network/ui/' + player.SideIconName.replace('_Side_', '_') + '.png'
        : player.CircleIcon ? 'https://enka.network' + player.CircleIcon : undefined;
      const background = gi && player.SideIconName
        ? 'https://enka.network/ui/' + player.SideIconName.replace('UI_AvatarIcon_Side_', 'UI_Gacha_AvatarImg_') + '.png'
        : player.Image ? 'https://enka.network' + player.Image : undefined;
      if (gi && name === '旅行者') {
        const male = id.startsWith('10000005');
        return [{ name: male ? '空' : '荧', aliases: [male ? 'Aether' : 'Lumine'], avatar, background }];
      }
      return [{ name, avatar, background, aliases: ['en', 'ja', 'zh-tw'].map(lang => names[lang]?.[hash]).filter(Boolean) }];
    });
  }
  if (game === 'starrail') {
    const base = raw + '/Mar-7th/StarRailRes/master/';
    type Rail = Record<string, { name: string; icon: string; portrait?: string }>;
    const [cn, en] = await Promise.all([get<Rail>(base + 'index_new/cn/characters.json'),
      get<Rail>(base + 'index_new/en/characters.json').catch(() => null)]);
    return Object.entries(cn).map(([id, c]) => {
      const hero = c.name === '{NICKNAME}';
      const male = Number(id) % 2 === 1;
      return { name: hero ? (male ? '穹' : '星') : c.name, avatar: c.icon ? base + c.icon : undefined,
        background: c.portrait ? base + c.portrait : undefined,
        aliases: hero ? [male ? 'Caelus' : 'Stelle'] : [en?.[id]?.name ?? ''] };
    });
  }
  if (game === 'bluearchive') {
    type Student = { Id: number; FamilyName: string; PersonalName: string; Name: string; IsReleased: boolean[] };
    const students = await get<Record<string, Student>>('https://schaledb.com/data/cn/students.json');
    return Object.values(students).filter(s => s.IsReleased?.some(Boolean) && s.PersonalName)
      .map(s => ({ name: (s.FamilyName ?? '') + s.PersonalName, aliases: [s.PersonalName, s.Name],
        avatar: `https://schaledb.com/images/student/icon/${s.Id}.webp`,
        background: `https://schaledb.com/images/student/portrait/${s.Id}.webp` }));
  }
  if (game === 'azurlane') {
    type Ship = { names: { cn: string; jp: string; en: string }; thumbnail: string; skins?: { image?: string }[] };
    const ships = await get<Ship[]>(raw + '/AzurAPI/azurapi-js-setup/master/ships.json');
    return ships.map(s => ({ name: s.names.cn || s.names.en, aliases: [s.names.jp, s.names.en], avatar: s.thumbnail,
      background: s.skins?.[0]?.image }));
  }
  const resources = raw + '/yuanyan3060/ArknightsGameResource/main/';
  type Operator = { name: string; appellation: string; isNotObtainable: boolean };
  const table = await get<Record<string, Operator>>(
    raw + '/Kengxxiao/ArknightsGameData/master/zh_CN/gamedata/excel/character_table.json');
  return Object.entries(table).filter(([id, c]) => id.startsWith('char_') && c.isNotObtainable === false)
    .map(([id, c]) => ({ name: c.name, aliases: [c.appellation],
      avatar: resources + 'avatar/' + id + '.png',
      background: resources + 'portrait/' + id + '_1.png' }));
}
