import test from 'node:test';
import assert from 'node:assert/strict';

// 在动态导入前设置环境变量（env.ts 在模块加载时读取并冻结配置）
process.env.WEIBO_COOKIE = 'SUB=test_cookie';
process.env.WEIBO_MOBILE_COOKIE = '';
process.env.WEIBO_SESSION_KEY = '';
process.env.X_BEARER_TOKEN = '';
process.env.ENRICH_TIMEOUT_MS = '2000';

const { enrichCoser, extractHandle, extractWeiboUid, extractWeiboName, readWeiboProfile } = await import(
  '../src/lib/enrich/coser.ts'
);

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('search combines title, work and character terms and treats wildcards literally', async () => {
  const { searchTerms, articleSearch, characterSearch, workSearch } = await import('../src/lib/db/search.ts');
  assert.deepEqual(searchTerms('  Blue_Archive＿Shiroko  SHIROKO '), ['blue', 'archive', 'shiroko']);
  assert.deepEqual(workSearch('BA'), workSearch('ba'));
  const query = articleSearch('BA 白子');
  assert.equal(query.AND.length, 2);
  assert.ok(query.AND[0].OR.some(field => field.work?.is.OR.some(n => n.aliases?.contains === 'ba')));
  assert.ok(query.AND[1].OR.some(field => field.character?.is.OR.some(n => n.aliases?.contains === '白子')));
  assert.equal(characterSearch('100%').OR[0].name.contains, '100\\%');
  assert.ok(characterSearch('BA 白子').AND[0].OR.some(field => field.work));
});

test('aliases keep hand-written names and resolve a character only within its work', async () => {
  const { mergeAliases } = await import('../src/lib/aliases.ts');
  const { matchTitleRelations } = await import('../src/lib/article-title.ts');
  const aliases = mergeAliases('蔚蓝档案', 'BA，碧蓝档案', ['ba', 'Blue Archive', 'Blue_Archive', '蔚蓝档案']);
  assert.equal(aliases, 'BA\n碧蓝档案\nBlue Archive');
  const work = { id: '1', name: '蔚蓝档案', aliases };
  const character = { id: '2', name: '砂狼白子', aliases: '白子\nShiroko', workId: '1', workName: work.name };
  const people = [character, { ...character, id: '3', workId: '2', workName: '其他' }];
  assert.equal(matchTitleRelations('白子', [work], people).character, undefined);
  assert.equal(matchTitleRelations('BASIC', [work], []).work, undefined);
  assert.deepEqual(matchTitleRelations('Blue_Archive BA 白子 Shiroko', [work], people), { work, character });
});

test('Danbooru character names omit unrelated pairing tags and extract qualified names', async () => {
  const { wikiNames } = await import('../src/lib/enrich/aliases.ts');
  const names = wikiNames({ title: 'shiroko_(blue_archive)', other_names: [
    '白子(碧蓝档案)', 'ShirokoFanart', '配对', 'Sunaookami_Shiroko',
  ] }, '砂狼白子', true);
  assert.deepEqual(names, ['shiroko', '白子', 'Sunaookami_Shiroko']);
});

test('non-game works import main and supporting characters, excluding guests and NPCs', async () => {
  const { workCast } = await import('../src/lib/enrich/work-cast.ts');
  const work = 'TestCast-' + Date.now();
  await withFetch(async url => {
    if (url.includes('/search/subjects')) return json({ data: [{ id: 5, name: work }] });
    if (url.endsWith('/subjects/5/characters')) return json([
      { id: 1, name: 'Hero', relation: '主角' }, { id: 2, name: 'Guest', relation: '客串' },
      { id: 3, name: 'Other', name_cn: '配角乙', relation: '配角' }, { id: 4, name: 'NPC', relation: '配角' },
      { id: 6, name: 'Unknown' },
    ]);
    if (url.endsWith('/characters/4')) return json({ name: 'NPC' });
    assert.ok(url.endsWith('/characters/1'));
    return json({ name: 'Hero', infobox: [{ key: '简体中文名', value: '主角甲' }] });
  }, async () => {
    const cast = await workCast(work);
    assert.deepEqual(cast.map(c => [c.name, c.aliases]), [['主角甲', 'Hero'], ['配角乙', 'Other']]);
  });
});

test('game rosters include playable guest characters, excluding trial versions and unrelated NPCs', async () => {
  const { gameRoster, gameFor } = await import('../src/lib/enrich/game-rosters.ts');
  assert.equal(gameFor('崩坏：星穹铁道'), 'starrail');
  assert.equal(gameFor('原神同人'), undefined);
  await withFetch(async url => {
    if (url.endsWith('loc.json')) return json({
      'zh-cn': { 1: '安柏', 2: '埃洛伊', 3: '凯瑟琳', 4: '安柏(试用)' }, en: { 2: 'Aloy' }
    });
    return json({ a: { NameTextMapHash: 1 }, b: { NameTextMapHash: 2 }, c: { NameTextMapHash: 4 } });
  }, async () => {
    const cast = await gameRoster('genshin');
    assert.deepEqual(cast.map(c => c.name), ['安柏', '埃洛伊']);
    assert.deepEqual(cast[1].aliases, ['Aloy']);
  });
});

test('parses weibo and X profile inputs', () => {
  assert.equal(extractWeiboUid('https://weibo.com/u/1234567890'), '1234567890');
  assert.equal(extractWeiboUid('https://www.weibo.com/u/1234567890?is_all=1'), '1234567890');
  assert.equal(extractWeiboUid('https://m.weibo.cn/u/1234567890'), '1234567890');
  assert.equal(extractWeiboUid('https://m.weibo.cn/profile/1234567890'), '1234567890');
  assert.equal(extractWeiboUid('weibo.com/1234567890/home'), '1234567890');
  assert.equal(extractWeiboUid('https://weibo.com/p/1005051234567890'), '1234567890');
  assert.equal(extractWeiboUid('https://weibo.com/n/%E4%BC%8A%E7%BB%87%E8%90%8C'), '');
  assert.equal(extractWeiboName('https://weibo.com/n/%E4%BC%8A%E7%BB%87%E8%90%8C'), '伊织萌');

  assert.equal(extractHandle('https://x.com/demo_coser?s=21'), 'demo_coser');
  assert.equal(extractHandle('https://twitter.com/demo_coser'), 'demo_coser');
  assert.equal(extractHandle('@demo_coser'), 'demo_coser');
  assert.equal(extractHandle('https://x.com/home'), '');
  assert.equal(extractHandle('伊织萌'), '');
});

test('Weibo probe scopes cookies to the selected host and does not follow redirects', async () => {
  await withFetch(async (url, init) => {
    assert.equal(new URL(url).hostname, 'm.weibo.cn');
    assert.equal(init.headers.Cookie, 'SUB=mobile_session; SUBP=example');
    assert.equal(init.redirect, 'error');
    return json({ data: { userInfo: { idstr: '123456', screen_name: 'Fixture' } } });
  }, async () => {
    const profile = await readWeiboProfile('123456', 'mobile', 'Cookie: SUB=mobile_session; SUBP=example');
    assert.equal(profile.name, 'Fixture');
  });
  await assert.rejects(() => readWeiboProfile('123456', 'desktop', 'SUB=a\nX-Test:b'), /单行 Cookie/);
});

test('fetches weibo profile by uid with cookie', async () => {
  const calls = [];
  const body = {
    ok: 1,
    data: {
      user: {
        id: 1234567890,
        idstr: '1234567890',
        screen_name: '伊织萌',
        description: 'coser bio',
        avatar_hd: 'http://tvax1.sinaimg.cn/avatar.jpg',
        cover_image_phone: 'https://wx1.sinaimg.cn/cover.jpg',
      },
    },
  };
  const result = await withFetch(
    async (url, init) => {
      calls.push({ url: String(url), headers: init?.headers ?? {} });
      return json(body);
    },
    () => enrichCoser('https://weibo.com/u/1234567890'),
  );

  assert.equal(result.source, 'weibo');
  assert.equal(result.handle, '1234567890');
  assert.equal(result.name, '伊织萌');
  assert.equal(result.description, 'coser bio');
  assert.equal(result.avatar, 'https://tvax1.sinaimg.cn/avatar.jpg');
  assert.equal(result.background, 'https://wx1.sinaimg.cn/cover.jpg');
  assert.equal(result.url, 'https://weibo.com/u/1234567890');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /weibo\.com\/ajax\/profile\/info\?uid=1234567890/);
  assert.match(String(calls[0].headers.Cookie ?? ''), /SUB=test_cookie/);
});

test('weibo falls back to mobile api when pc endpoint fails', async () => {
  const result = await withFetch(
    async (url) => {
      if (String(url).includes('weibo.com/ajax/profile/info')) return json({}, 500);
      return json({
        ok: 1,
        data: {
          userInfo: {
            idstr: '987654',
            screen_name: 'Coser Weibo',
            description: 'mobile',
            profile_image_url: 'https://tvax2.sinaimg.cn/avatar.jpg',
            cover_image: 'https://wx2.sinaimg.cn/cover.jpg',
          },
        },
      });
    },
    () => enrichCoser('https://m.weibo.cn/profile/987654'),
  );

  assert.equal(result.source, 'weibo');
  assert.equal(result.handle, '987654');
  assert.equal(result.name, 'Coser Weibo');
  assert.equal(result.avatar, 'https://tvax2.sinaimg.cn/avatar.jpg');
  assert.equal(result.background, 'https://wx2.sinaimg.cn/cover.jpg');
});

test('searches weibo users by name then loads matching profile', async () => {
  const calls = [];
  const result = await withFetch(
    async (url) => {
      calls.push(String(url));
      if (String(url).includes('containerid=')) {
        return json({
          ok: 1,
          data: {
            cards: [
              {
                card_group: [
                  { user: { id: 333, idstr: '333', screen_name: '无关账号' } },
                  { user: { id: 222, idstr: '222', screen_name: '伊织萌Official' } },
                ],
              },
            ],
          },
        });
      }
      if (String(url).includes('uid=222')) {
        return json({
          ok: 1,
          data: {
            user: {
              idstr: '222',
              screen_name: '伊织萌Official',
              description: 'official',
              avatar_hd: 'https://a.example/avatar.jpg',
            },
          },
        });
      }
      return json({ ok: 0 });
    },
    () => enrichCoser('伊织萌'),
  );

  assert.equal(result.source, 'weibo');
  assert.equal(result.handle, '222');
  assert.equal(result.name, '伊织萌Official');
  assert.ok(calls.some((item) => item.includes('containerid=')));
  assert.ok(calls.some((item) => item.includes('uid=222')));
  assert.ok(!calls.some((item) => item.includes('uid=333')));
});

test('fetches X profile through fxtwitter mirror', async () => {
  const result = await withFetch(
    async (url) => {
      assert.match(String(url), /api\.fxtwitter\.com\/demo_coser/);
      return json({
        user: {
          screen_name: 'demo_coser',
          name: 'Demo Coser',
          description: 'hello',
          avatar_url: 'https://pbs.twimg.com/a_normal.jpg',
          banner_url: 'https://pbs.twimg.com/banner.jpg',
          url: 'https://x.com/demo_coser',
        },
      });
    },
    () => enrichCoser('https://x.com/demo_coser'),
  );

  assert.equal(result.source, 'x-mirror');
  assert.equal(result.handle, 'demo_coser');
  assert.equal(result.name, 'Demo Coser');
  assert.equal(result.avatar, 'https://pbs.twimg.com/a_400x400.jpg');
  assert.equal(result.background, 'https://pbs.twimg.com/banner.jpg');
});
