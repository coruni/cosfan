import type { Prisma } from '@/generated/prisma/client';
type Tx = Prisma.TransactionClient;

export async function notify(
  tx: Tx,
  userId: bigint | null | undefined,
  type: 'SYSTEM' | 'COMMENT' | 'LIKE',
  title: string,
  content: string,
) {
  if (!userId) return;
  const row = await tx.config.findUnique({ where: { key: 'user_config:' + userId } });
  const pref = {
    SYSTEM: 'enableSystemNotification',
    COMMENT: 'enableCommentNotification',
    LIKE: 'enableLikeNotification',
  }[type];
  if (row?.value) {
    try {
      if (JSON.parse(row.value)?.[pref] === false) return;
    } catch {
      return;
    }
  }
  await tx.message.create({ data: { userId, type, title, content } });
  return true;
}

export async function notifyComment(
  tx: Tx,
  row: { articleId: bigint; parentId: bigint | null; userId: bigint; content: string },
) {
  const article = await tx.article.findUnique({ where: { id: row.articleId } });
  const parent = row.parentId ? await tx.comment.findUnique({ where: { id: row.parentId } }) : null;
  const target = parent?.userId ?? article?.authorId;
  if (target && target !== row.userId)
    await notify(
      tx,
      target,
      'COMMENT',
      parent ? '有人回复了你的评论' : '图集收到新评论',
      '《' + article?.title + '》 ' + row.content.slice(0, 300),
    );
}

export async function award(tx: Tx, userId: bigint, event: string, name: string, points: number) {
  if (!Number.isSafeInteger(points) || points <= 0) return false;
  const result = await tx.pointsEntry.createMany({
    data: [{ userId, event, name, points }],
    skipDuplicates: true,
  });
  if (result.count)
    await tx.user.update({ where: { id: userId }, data: { points: { increment: points } } });
  return !!result.count;
}

export function inviteCutoff(days: unknown) {
  const n = Number(days);
  return Number.isInteger(n) && n > 0 && n <= 3650 ? new Date(Date.now() - n * 86400000) : new Date(0);
}
