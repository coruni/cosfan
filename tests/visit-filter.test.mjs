import test from 'node:test';
import assert from 'node:assert/strict';

process.env.REDIS_URL = '';
const { isPageVisit, registerVisit, newVisitTicket, confirmVisit, allowAppView } =
  await import('../src/lib/visit-filter.ts');
const browser = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const path = '/article/123';
const request = (headers = {}, method = 'GET') => new Request('https://example.org' + path, {
  headers: { 'user-agent': browser, ...headers }, method,
});
const app = request({ 'user-agent': 'okhttp/4.12.0' });

test('only normal document navigations qualify for web statistics', () => {
  assert.equal(isPageVisit(request({ 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }), path), true);
  for (const headers of [
    {'user-agent': ''}, {'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)'},
    {'user-agent': 'curl/8.1'}, {'user-agent': 'python-requests/2.32.1'},
    {'user-agent': browser.replace('Chrome', 'HeadlessChrome')}, {'purpose': 'prefetch'},
    {'sec-purpose': 'prefetch;prerender'}, {'x-moz': 'prefetch'}, {'sec-fetch-mode': 'cors'},
    {'sec-fetch-dest': 'iframe'}, {accept: 'application/json'},
  ]) assert.equal(isPageVisit(request(headers), path), false, JSON.stringify(headers));
  assert.equal(isPageVisit(request({}, 'HEAD'), path), false);
  assert.equal(isPageVisit(app, path), false);
  assert.equal(isPageVisit(request(), '/dashboard'), false);
});

test('a rendered page counts once, after dwell, on its original account and device', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const visit = async () => {
    const id = newVisitTicket();
    await registerVisit(id, request(), path, 'test-device', 72);
    return id;
  };
  const confirm = (id, device = 'test-device', user = 72) =>
    confirmVisit(id, request({}, 'POST'), device, user, '127.0.0.1');
  const id = await visit();
  assert.equal(await confirm(id), null);
  now += 1500;
  assert.equal(await confirm(id, 'other'), null);
  assert.equal(await confirm(id, 'test-device', 9), null);
  const results = await Promise.all(Array.from({ length: 10 }, () => confirm(id)));
  assert.deepEqual(results.filter(Boolean).map(item => item.articleId), [123]);
  const second = await visit();
  now += 1600;
  assert.equal(await confirm(second), null);
  assert.equal(await allowAppView(app, 72, 123), false);
  now += 30000;
  assert.equal(await confirm(id), null);
  assert.equal(await allowAppView(app, 72, 123), true);
  const expired = await visit();
  now += 601000;
  assert.equal(await confirm(expired), null);
});

test('app counts authenticated native requests, filtering automated and burst traffic', async () => {
  assert.equal(await allowAppView(request({'user-agent':'Googlebot/2.1'}), 33, 1), false);
  assert.equal(await allowAppView(app, 0, 1), false);
  const counts = await Promise.all(Array.from({ length: 50 }, (_, i) => allowAppView(app, 33, i + 1)));
  assert.equal(counts.filter(Boolean).length, 40);
});
