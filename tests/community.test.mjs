import test from 'node:test';
import assert from 'node:assert/strict';
import { award, inviteCutoff, notify, notifyComment } from '../src/lib/community.ts';
import { validateConfigItem } from '../src/lib/config/validate.ts';
import { commentCreateSchema } from '../src/lib/validation/forms.ts';

test('unlimited and expiring invitations', () => {
  assert.equal(inviteCutoff('0').getTime(), 0);
  const now = Date.now();
  const cutoff = inviteCutoff('7').getTime();
  assert.ok(cutoff >= now - 7 * 86400000 && cutoff <= Date.now() - 7 * 86400000);
  assert.ok(validateConfigItem('invite_code_expire_days', '-1'));
});

test('commission uses a fraction and app links must use HTTP(S)', () => {
  assert.equal(validateConfigItem('commission_rate', '0.15'), null);
  for (const v of ['15', '-0.01', 'NaN']) assert.ok(validateConfigItem('commission_rate', v));
  assert.ok(validateConfigItem('app_download_url', 'javascript:void(0)'));
  assert.equal(validateConfigItem('app_download_url', 'https://example.org/app'), null);
});

test('an empty parent field posts a root comment', () => {
  const input = { articleId: '23', content: 'test', parentId: '' };
  assert.equal(commentCreateSchema.parse(input).parentId, undefined);
  assert.equal(commentCreateSchema.parse({ ...input, parentId: '8' }).parentId, 8);
});

test('points are awarded only for a new ledger event', async () => {
  let points = 0;
  const events = new Set();
  const tx = {
    pointsEntry: {
      createMany: async ({ data }) => {
        const prior = events.size;
        events.add(data[0].event);
        return { count: events.size - prior };
      },
    },
    user: {
      update: async ({ data }) => {
        points += data.points.increment;
      },
    },
  };
  assert.equal(await award(tx, 1n, 'claim:1:2', 'event', 5), true);
  assert.equal(await award(tx, 1n, 'claim:1:2', 'event', 5), false);
  assert.equal(await award(tx, 1n, 'invalid', 'event', -5), false);
  assert.equal(points, 5);
});

test('notification preferences, reply recipient and self-replies', async () => {
  const sent = [];
  const tx = {
    config: { findUnique: async () => ({ value: JSON.stringify({ enableLikeNotification: false }) }) },
    message: { create: async ({ data }) => sent.push(data) },
    article: { findUnique: async () => ({ authorId: 1n, title: 'test' }) },
    comment: { findUnique: async () => ({ userId: 2n }) },
  };
  await notify(tx, 1n, 'LIKE', 'like', 'test');
  const row = { userId: 3n, articleId: 10n, parentId: null, content: 'test' };
  await notifyComment(tx, row);
  await notifyComment(tx, { ...row, parentId: 5n });
  await notifyComment(tx, { ...row, parentId: 5n, userId: 2n });
  assert.deepEqual(
    sent.map((m) => m.userId),
    [1n, 2n],
  );
});
