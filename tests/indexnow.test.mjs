import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PUBLIC_SITE_URL = 'https://example.org';
const { readyForIndexNow, submitIndexNowArticle, submitIndexNowDeletion } =
  await import('../src/lib/indexnow.ts');

function article() {
  const images = ['cover', 'second'].map(url => ({ url, ok: true, isSafe: true }));
  return {
    id: 1n, status: 'PUBLISHED', isNsfw: false, coser: { nsfwAllArticles: false },
    listRequireLogin: false, requireLogin: false, requirePayment: false,
    requireMembership: false, requireFollow: false,
    cover: 'cover', images: [{ url: 'cover' }, { url: 'second' }],
    moderationJobs: [{ id: 22n, status: 'DONE', result: JSON.stringify({ imageCount: 2, images }) }],
  };
}

test('only the newest successful review of the entire current gallery can submit', () => {
  const row = article();
  assert.equal(readyForIndexNow(row, 22n), true);
  assert.equal(readyForIndexNow(row, 21n), false);
  assert.equal(readyForIndexNow({ ...row, moderationJobs: [] }), false);
  for (const status of ['PENDING', 'RUNNING', 'FAILED', 'SKIPPED']) {
    const jobs = [{ ...row.moderationJobs[0], id: 23n, status }, ...row.moderationJobs];
    assert.equal(readyForIndexNow({ ...row, moderationJobs: jobs }), false);
  }
  assert.equal(readyForIndexNow({ ...row, cover: 'new-cover' }), false);
  assert.equal(readyForIndexNow({ ...row, images: [{ url: 'changed' }] }), false);
  for (const result of [null, 'invalid', JSON.stringify({ imageCount: 2, images: [
    { url: 'cover', ok: true }, { url: 'second', ok: false },
  ] })]) {
    row.moderationJobs[0].result = result;
    assert.equal(readyForIndexNow(row), false);
  }
});

test('text alone does not require an image review and still respects article visibility', () => {
  const text = { ...article(), cover: null, images: [], moderationJobs: [] };
  assert.equal(readyForIndexNow(text), true);
  assert.equal(readyForIndexNow({ ...text, isNsfw: true }), false);
});

test('check current flags before sending, including a change from public to NSFW', async t => {
  let current = article();
  globalThis.__prisma = {
    config: { findMany: async () => [
      { key: 'seo_indexnow_enabled', value: 'true' },
      { key: 'seo_indexnow_key', value: 'mock-indexnow-key' },
    ] },
    article: { findUnique: async () => current },
  };
  t.after(() => { delete globalThis.__prisma; });
  const send = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));
  for (const patch of [
    { isNsfw: true }, { coser: { nsfwAllArticles: true } },
    { status: 'PENDING' }, { status: 'DRAFT' }, { requireLogin: true },
    { listRequireLogin: true }, { requireMembership: true }, { requireFollow: true },
    { requirePayment: true }, { moderationJobs: [] },
  ]) {
    current = { ...article(), ...patch };
    await submitIndexNowArticle(1n, 22n);
    await submitIndexNowDeletion(current);
  }
  current = null;
  await submitIndexNowArticle(1n, 22n);
  current = article();
  await submitIndexNowArticle(1n, 21n);
  assert.equal(send.mock.callCount(), 0);
  await submitIndexNowArticle(1n, 22n);
  assert.equal(send.mock.callCount(), 1);
  await submitIndexNowDeletion(current);
  assert.equal(send.mock.callCount(), 2);
});
