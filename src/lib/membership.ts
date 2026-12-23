import type { Prisma } from '@/generated/prisma/client';

export function activeMember(user: { isMember: boolean; membershipEnd: Date | null }, now = Date.now()) {
  return user.isMember && (user.membershipEnd === null || user.membershipEnd.getTime() > now);
}

export function galleryEvent(userId: bigint, articleId: bigint) {
  return `gallery:${userId}:${articleId}`;
}

export function previewLimit(value: number | string | null | undefined) {
  const count = Number(value ?? 5);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

export function redeemable(article: {
  requireMembership?: boolean;
  requirePayment?: boolean;
  requireFollow?: boolean;
}) {
  return !!article.requireMembership && !article.requirePayment && !article.requireFollow;
}

export async function redeemGallery(
  tx: Prisma.TransactionClient,
  userId: bigint,
  articleId: bigint,
  quotedCost: number,
) {
  // Serialize with other redemptions and paid membership renewals.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: { isMember: true, membershipEnd: true, points: true },
  });
  if (activeMember(user)) return 'member';
  const event = galleryEvent(userId, articleId);
  if (await tx.pointsEntry.findUnique({ where: { event } })) return 'owned';
  const setting = await tx.config.findUnique({ where: { key: 'membership_gallery_points' } });
  const cost = Number(setting?.value);
  if (!Number.isSafeInteger(cost) || cost <= 0 || cost !== quotedCost) return 'price';
  if (user.points < cost) return 'insufficient';
  const article = await tx.article.findUnique({
    where: { id: articleId },
    select: {
      status: true, title: true, requireMembership: true, requirePayment: true, requireFollow: true,
      _count: { select: { images: true, downloads: true } },
    },
  });
  if (!article || article.status !== 'PUBLISHED' || !redeemable(article)
    || !(article._count.images || article._count.downloads)) return 'unavailable';
  if (!article._count.downloads) {
    const preview = await tx.config.findUnique({ where: { key: 'membership_preview_images' } });
    if (article._count.images <= previewLimit(preview?.value)) return 'unavailable';
  }
  await tx.pointsEntry.create({
    data: { userId, event, points: -cost, name: '兑换图集《' + article.title + '》' },
  });
  await tx.user.update({ where: { id: userId }, data: { points: { decrement: cost } }, select: { id: true } });
  return 'redeemed';
}
