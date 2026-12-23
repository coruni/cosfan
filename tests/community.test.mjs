import test from 'node:test';
import assert from 'node:assert/strict';
import { award, inviteCutoff, notify, notifyComment } from '../src/lib/community.ts';
import { validateConfigItem } from '../src/lib/config/validate.ts';
import { commentCreateSchema } from '../src/lib/validation/forms.ts';
import { activeMember, previewLimit, redeemGallery } from '../src/lib/membership.ts';
import { mapArticle } from '../src/lib/db/mappers.ts';

test('membership respects expiry, disabled accounts and lifetime plans', () => {
  const user = { isMember: true, membershipEnd: new Date(100) };
  assert.equal(activeMember(user, 99), true);
  assert.equal(activeMember(user, 100), false);
  assert.equal(activeMember({ ...user, isMember: false }, 99), false);
  assert.equal(activeMember({ ...user, membershipEnd: null }), true);
});

test('VIP preview keeps the cover and count but hides body, gallery and download secrets', () => {
  const row = {
    requireMembership: true, cover: 'cover', content: 'private',
    images: [{ url: 'image' }], downloads: [{ url: 'link', password: 'secret' }],
  };
  const preview = mapArticle(row);
  assert.equal(preview.cover, 'cover');
  assert.equal(preview.imageCount, 1);
  assert.equal(preview.content, null);
  assert.deepEqual(preview.images, []);
  for (const role of ['member', 'redeemed']) {
    const article = mapArticle(row, undefined, role);
    assert.deepEqual(article.images, ['image']);
    assert.equal(article.downloads[0].url, '');
    assert.equal(article.downloads[0].password, null);
  }
  assert.equal(mapArticle(row, undefined, 'admin').downloads[0].url, 'link');
  assert.equal(mapArticle({ ...row, requirePayment: true }, undefined, 'redeemed').membershipLocked, true);
});

test('VIP detail preview is ordered, bounded and independent of download access', () => {
  const row = {
    requireMembership: true,
    images: [6, 3, 2, 4, 1, 5].map(sort => ({ sort, url: String(sort) })),
  };
  const preview = count => mapArticle(row, undefined, 'preview', previewLimit(count));
  assert.deepEqual(preview(undefined).images, ['1', '2', '3', '4', '5']);
  assert.equal(preview(5).imageCount, 6);
  assert.equal(preview(5).membershipLocked, true);
  assert.equal(preview(0).cover, '1');
  assert.deepEqual(preview('0').images, []);
  assert.deepEqual(preview('2').images, ['1', '2']);
  assert.equal(preview(10).membershipLocked, false);
  const withDownload = mapArticle({ ...row, downloads: [{ url: 'secret' }] }, undefined, 'preview', 6);
  assert.equal(withDownload.membershipLocked, true);
  assert.equal(withDownload.downloads[0].url, '');
  for (const role of ['admin', 'member', 'redeemed']) {
    assert.equal(mapArticle(row, undefined, role, 2).images.length, 6);
  }
  for (const value of ['-1', '1.5', 'NaN', '']) assert.ok(validateConfigItem('membership_preview_images', value));
  assert.equal(validateConfigItem('membership_preview_images', '0'), null);
});

test('single-gallery redemption validates price and eligibility and debits once', async () => {
  const user = { points: 30, isMember: false, membershipEnd: null };
  const article = { status: 'PUBLISHED', requireMembership: true, _count: { images: 4 } };
  const entries = new Map();
  const tx = {
    $queryRaw: async () => [],
    user: {
      findUniqueOrThrow: async () => user,
      update: async ({ data }) => { user.points -= data.points.decrement; },
    },
    article: { findUnique: async () => article },
    config: { findUnique: async ({ where }) => ({ value: where.key === 'membership_gallery_points' ? '20' : '5' }) },
    pointsEntry: {
      findUnique: async ({ where }) => entries.get(where.event),
      create: async ({ data }) => entries.set(data.event, data),
    },
  };
  for (const v of ['-1', '1.2', '2147483648']) assert.ok(validateConfigItem('membership_gallery_points', v));
  assert.equal(validateConfigItem('membership_gallery_points', '0'), null);
  assert.equal(await redeemGallery(tx, 1n, 2n, 1), 'price');
  for (const flags of [{ status: 'DRAFT' }, { requireFollow: true }, { requirePayment: true }, { requireMembership: false }]) {
    const other = { ...tx, article: { findUnique: async () => ({ ...article, ...flags }) } };
    assert.equal(await redeemGallery(other, 1n, 2n, 20), 'unavailable');
  }
  user.isMember = true;
  assert.equal(await redeemGallery(tx, 1n, 2n, 20), 'member');
  user.membershipEnd = new Date(0);
  assert.equal(await redeemGallery(tx, 1n, 2n, 20), 'unavailable');
  assert.equal(user.points, 30);
  article._count.downloads = 1;
  assert.equal(await redeemGallery(tx, 1n, 2n, 20), 'redeemed');
  assert.equal(await redeemGallery(tx, 1n, 2n, 20), 'owned');
  assert.equal(await redeemGallery(tx, 1n, 3n, 20), 'insufficient');
  assert.equal(entries.get('gallery:1:2').points, -20);
  assert.equal(user.points, 10);
});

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
