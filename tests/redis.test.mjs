import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

process.env.REDIS_PREFIX = 'cosfan:test:' + randomUUID() + ':';
process.env.REDIS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.REQUESTS_PER_MINUTE = '2';
const { env } = await import('../src/lib/env.ts');
const { sharedRedis, cacheGet, cacheInvalidate } = await import('../src/lib/cache/index.ts');
const { privateGet, privateSet } = await import('../src/lib/cache/private.ts');
const { withLease } = await import('../src/lib/cache/lease.ts');
const { authLimit, trafficLimit } = await import('../src/lib/auth/limits.ts');

test('shared Redis cache, quotas, leases and recovery', { skip: !env.redisUrl }, async t => {
  const driver = await sharedRedis();
  t.after(async () => {
    try { await driver.flushPrefix(''); } finally { driver.client.disconnect(); }
  });
  const key = 'config:private:test';
  await privateSet(key, { token: 'example-plaintext' });
  const stored = await cacheGet(key);
  assert.ok(stored && !stored.includes('example-plaintext'));
  assert.deepEqual(await privateGet(key), { token: 'example-plaintext' });
  await driver.set(key + '2', stored, 10);
  assert.equal(await privateGet(key + '2'), null);
  await cacheInvalidate('config:');
  assert.equal(await privateGet(key), null);

  const attempts = await Promise.all(Array.from({length: 40}, () => authLimit('login', 'a', 'en')));
  assert.equal(attempts.filter(x => x === null).length, 30);
  assert.equal(attempts.filter(x => x?.status === 429).length, 10);
  assert.equal(await authLimit('login', 'b', 'en'), null);
  assert.equal(await authLimit('register', 'a', 'en'), null);
  assert.equal(await trafficLimit('a', 'zh'), null);
  assert.equal(await trafficLimit('a', 'zh'), null);
  assert.equal((await trafficLimit('a', 'zh')).status, 429);

  let active = 0;
  await Promise.all(Array.from({length: 4}, () => withLease('same', async () => {
    assert.equal(++active, 1);
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
  }, true)));
  await assert.rejects(withLease('throws', async () => { throw Error('task failed'); }), /task failed/);
  assert.equal(await withLease('throws', async () => 1, true), 1);

  await driver.quit();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await trafficLimit('a', 'zh')).status, 429);
});
