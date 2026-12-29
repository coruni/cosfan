import test from 'node:test';
import assert from 'node:assert/strict';

process.env.REDIS_URL = 'redis://127.0.0.1:1';
const { cached } = await import('../src/lib/cache/index.ts');
const { withLease } = await import('../src/lib/cache/lease.ts');
const { authLimit, trafficLimit } = await import('../src/lib/auth/limits.ts');
const { getProofStore } = await import('../src/lib/proofs.ts');

test('unavailable Redis preserves ordinary reads and denies security-sensitive operations', async () => {
  assert.equal(await cached('example', 10, async () => 42), 42);
  assert.equal(await cached('example', 10, async () => 43), 43);
  assert.equal(await trafficLimit('example', 'en'), null);
  assert.equal((await authLimit('login', 'example', 'en')).status, 503);
  await assert.rejects(getProofStore());
  assert.equal(await withLease('image', async () => 1), 1);
  await assert.rejects(withLease('storage', async () => assert.fail(), true), /Redis/);
});
