import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { env } from '../src/lib/env.ts';
import { createProofStore } from '../src/lib/proofs.ts';
import { isDownloadChallenge } from '../src/lib/download-proof.ts';

test('the Web worker only receives well-formed download challenges', () => {
  const id = 'a'.repeat(40);
  assert.ok(isDownloadChallenge({ id, difficulty: 19 }));
  for (const difficulty of [0, -1, 1.5, '19', 33, NaN, null]) {
    assert.equal(isDownloadChallenge({ id, difficulty }), false);
  }
  assert.equal(isDownloadChallenge({ id: 'bad', difficulty: 19 }), false);
  assert.equal(isDownloadChallenge(null), false);
});

test('Redis download proofs across two instances', { skip: !env.redisUrl }, async (t) => {
  const prefix = env.redisPrefix + 'test:' + randomUUID() + ':';
  const clients = [0, 1].map(() => new Redis(env.redisUrl, { retryStrategy: () => null }));
  t.after(() => clients.forEach(client => client.disconnect()));
  const stores = clients.map(client => createProofStore(client, prefix, 10));
  const args = ['ip', '1', 'device'];
  const issue = i => stores[i % 2].issue(...args);
  const results = await Promise.all(Array.from({length: 40}, (_, i) => issue(i)));
  const issued = results.filter(Boolean);
  assert.equal(issued.length, 20);
  assert.ok(await stores[1].issue('other', '1', 'device'));

  const challenge = issued[0];
  let nonce;
  globalThis.self = { postMessage(value) { nonce = value; } };
  try {
    await import('../src/scripts/download.worker.ts');
    self.onmessage({ data: challenge });
  } finally {
    delete globalThis.self;
  }
  const { id } = challenge;
  assert.equal(await stores[1].consume(id, 'ip', '2', 'device', nonce), false);
  assert.equal(await stores[1].consume(id, 'other', '1', 'device', nonce), false);
  assert.equal(await stores[1].consume(id, 'ip', '1', 'other', nonce), false);
  const attempts = await Promise.all(Array.from({length: 32}, (_, i) =>
    stores[i % 2].consume(id, ...args, nonce)));
  assert.equal(attempts.filter(Boolean).length, 1);

  const client = clients[0];
  const find = async suffix => {
    for await (const batch of client.scanStream({ match: prefix + '*' + suffix })) {
      if (batch.length) return batch[0];
    }
    throw Error('Missing proof key');
  };
  const key = await find(issued[1].id);
  const limit = key.slice(0, key.lastIndexOf('}:') + 2) + 'limit';
  assert.ok(Math.abs(await client.ttl(key) - 120) < 5);
  assert.ok(Math.abs(await client.ttl(limit) - 60) < 5);
  await client.pexpire(key, 1);
  await client.pexpire(limit, 1);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await stores[1].consume(issued[1].id, ...args, nonce), false);
  assert.ok(await issue(1));
  assert.equal(await stores[0].consume(issued[2].id, ...args, -1), false);
  assert.equal(await client.exists(prefix + 'missing'), 0);
  await assert.rejects(find(issued[2].id), /Missing proof key/);
});
