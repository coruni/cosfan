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
