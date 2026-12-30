import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { cachePhotos } from '../mobile/src/cachePhotos.ts';
import { readProgress, saveProgress } from '../src/lib/gallery-progress.ts';

test('resume is per account, keeps the last 50 and tolerates unavailable storage', t => {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  for (let i = 1; i <= 51; i++) saveProgress('me', String(i), 8);
  assert.equal(Object.keys(readProgress('me')).length, 50);
  assert.equal(readProgress('me')['1'], undefined);
  assert.equal(readProgress('me')['51'], 8);
  assert.deepEqual(readProgress('guest'), {});
  saveProgress('me', '51', 1);
  assert.equal(readProgress('me')['51'], undefined);
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw Error('disabled'); } });
  saveProgress('me', '42', 2);
  assert.deepEqual(readProgress('me'), {});
});

test('image queue uses only supplied URLs, deduplicates, tracks failures and stops scheduling on cancel', async () => {
  const photo = { src: 'visible', preview: 'blur' };
  const calls = [];
  const results = [];
  await cachePhotos([photo, photo, { src: 'error', preview: 'error' }], new AbortController().signal,
    async path => {
      calls.push(path);
      if (path === 'error') throw Error('offline');
      return true;
    }, (...progress) => results.push(progress));
  assert.deepEqual(calls.sort(), ['blur', 'error', 'visible']);
  assert.deepEqual(results.at(-1), [3, 1]);
  const controller = new AbortController();
  let started = 0;
  await cachePhotos(Array.from({length: 12}, (_, i) => ({src: 'p'+i, preview: 'q'+i})),
    controller.signal, async () => {
      started++;
      await Promise.resolve();
      controller.abort();
      return true;
    }, () => assert.fail('progress after cancel'));
  assert.equal(started, 3);
});

test('active readers count unique accounts at UTC+8 day boundaries', async t => {
  process.env.REDIS_URL = '';
  const db = new PGlite();
  t.after(async () => { delete globalThis.__prisma; await db.close(); });
  await db.exec(`
    CREATE TABLE users(id bigint, status text);
    INSERT INTO users SELECT id, 'ACTIVE' FROM generate_series(1,5) AS id;
    INSERT INTO users VALUES (6, 'BANNED');
    CREATE TABLE browse_histories(user_id bigint, created_at timestamp);
    INSERT INTO browse_histories VALUES
      (6,'2026-01-31 01:00'), (1,'2026-01-30 16:00'), (1,'2026-01-31 01:00'), (2,'2026-01-24 16:00'),
      (3,'2026-01-24 15:59'), (4,'2026-01-01 16:00'), (5,'2026-01-01 15:59');
  `);
  globalThis.__prisma = {
    async $queryRaw(parts, ...args) {
      const sql = parts.map((part, i) => i ? '$' + i + part : part).join('');
      return (await db.query(sql, args)).rows;
    },
  };
  const { getActiveReaders } = await import('../src/lib/site-stats.ts');
  assert.deepEqual(await getActiveReaders(new Date('2026-01-31T05:00:00Z')), {today:1, week:2, month:4});
});
