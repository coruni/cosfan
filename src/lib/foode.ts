import type { Prisma } from "@/generated/prisma/client";
import { getDb } from "./db/client";
import { award } from "./community";

type Tx = Prisma.TransactionClient;
export const dayKey = (offset = 0, now = Date.now()) =>
  new Date(now + 28800000 + offset * 86400000).toISOString().slice(0, 10);

export async function metric(kind: string, label: string, value = 1) {
  const db = getDb();
  if (!db || !label) return;
  await db.$executeRaw`INSERT INTO foode.metrics(day,kind,label,n)
    VALUES (${dayKey()}::date,${kind},${label.slice(0, 120)},${value})
    ON CONFLICT(day,kind,label) DO UPDATE SET n=foode.metrics.n+excluded.n`.catch(
    () => {},
  );
}

export async function tasks(tx: Tx, userId: bigint, now = Date.now()) {
  const today = dayKey(0, now);
  const prefix = "daily:" + userId + ":";
  const [entries, read, user, total, badges] = await Promise.all([
    tx.pointsEntry.findMany({
      where: { userId, event: { startsWith: prefix } },
      orderBy: { id: "desc" },

      select: { event: true },
    }),
    tx.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::int n FROM foode.reads WHERE user_id=${userId} AND day=${today}::date`,
    tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        points: true,
        nickname: true,
        description: true,
        invitedById: true,
      },
    }),
    tx.pointsEntry.count({ where: { userId, event: { startsWith: prefix } } }),
    tx.$queryRaw<
      { frame: string }[]
    >`SELECT frame FROM foode.badges WHERE user_id=${userId}`,
  ]);
  const dates = new Set(entries.map((e) => e.event.slice(prefix.length)));
  const signed = dates.has(today);
  let streak = 0;
  while (dates.has(dayKey((signed ? 0 : -1) - streak, now))) streak++;
  return {
    today,
    signed,
    streak,
    total,
    level: 1 + Math.floor(Math.sqrt(total)),
    frame: badges[0]?.frame ?? "",
    count: read[0].n,
    points: user.points,
    complete: !!user.nickname?.trim() && !!user.description?.trim(),
  };
}

export async function reward(
  tx: Tx,
  userId: bigint,
  action: string,
  cost: number,
  now = Date.now(),
) {
  await tx.$queryRaw`SELECT id FROM users WHERE id=${userId} FOR UPDATE`;
  const state = await tasks(tx, userId, now);
  if (action === "checkIn") {
    const points = (state.streak + 1) % 7 === 0 ? 25 : 5;
    if (state.signed) return false;
    return award(
      tx,
      userId,
      "daily:" + userId + ":" + state.today,
      "每日签到",
      points,
    );
  }
  if (action === "readReward" && state.count >= 5) {
    const paid = await award(
      tx,
      userId,
      "read:" + userId + ":" + state.today,
      "浏览 5 套图集",
      3,
    );
    if (paid && state.total >= 3) {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { invitedById: true },
      });
      if (user.invitedById && user.invitedById !== userId)
        await award(tx, user.invitedById, "referral:" + userId, "有效邀请", 30);
    }
    return paid;
  }
  if (action === "profileReward" && state.complete)
    return award(tx, userId, "profile:" + userId, "完善资料", 10);
  if (action === "dayPass") {
    const setting = await tx.config.findUnique({
      where: { key: "membership_day_points" },
    });
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { membershipEnd: true, isMember: true },
    });
    if (user.isMember && !user.membershipEnd) return false;
    if (
      !Number.isSafeInteger(cost) ||
      cost <= 0 ||
      cost !== Number(setting?.value) ||
      state.points < cost
    )
      return false;
    const end = new Date(
      Math.max(now, user.isMember ? (user.membershipEnd?.getTime() ?? 0) : 0) +
        86400000,
    );
    const created = await tx.pointsEntry.createMany({
      data: [
        {
          event: "pass:" + userId + ":" + state.today,
          userId,
          points: -cost,
          name: "兑换 24 小时会员",
        },
      ],
      skipDuplicates: true,
    });
    if (!created.count) return false;
    await tx.user.update({
      where: { id: userId },
      data: { points: { decrement: cost }, isMember: true, membershipEnd: end },
    });
    return true;
  }
  return false;
}

export async function setPreference(
  tx: Tx,
  uid: bigint,
  action: string,
  id: bigint,
  value: string,
) {
  if (action === "frame") {
    const { level } = await tasks(tx, uid);
    if (!["", "rose", "gold"].slice(0, level).includes(value)) return false;
    await tx.$executeRaw`INSERT INTO foode.badges(user_id,frame) VALUES(${uid},${value})
      ON CONFLICT(user_id) DO UPDATE SET frame=excluded.frame`;
    return true;
  }
  if (!id) return false;
  if (action === "follow" || action === "unfollow") {
    if (action === "unfollow") {
      await tx.$executeRaw`DELETE FROM foode.follows WHERE user_id=${uid} AND coser_id=${id}`;
    } else {
      if (!(await tx.category.findFirst({ where: { id, status: "ENABLED" } })))
        return false;
      await tx.$executeRaw`INSERT INTO foode.follows(user_id,coser_id) VALUES (${uid},${id}) ON CONFLICT DO NOTHING`;
    }
    return true;
  }
  if (action === "folder") {
    if (
      value.length > 40 ||
      !(await tx.favorite.findUnique({
        where: { userId_articleId: { userId: uid, articleId: id } },
      }))
    )
      return false;
    await tx.$executeRaw`INSERT INTO foode.preferences(user_id,article_id,folder) VALUES (${uid},${id},${value || null})
      ON CONFLICT(user_id,article_id) DO UPDATE SET folder=excluded.folder`;
    return true;
  }
  if (action === "hide" || action === "restore") {
    if (!(await tx.article.findFirst({ where: { id, status: "PUBLISHED" } })))
      return false;
    await tx.$executeRaw`INSERT INTO foode.preferences(user_id,article_id,hidden) VALUES (${uid},${id},${action === "hide"})
      ON CONFLICT(user_id,article_id) DO UPDATE SET hidden=excluded.hidden`;
    return true;
  }
  return false;
}

export async function trackRead(userId: bigint | null, articleId: number) {
  const db = getDb();
  if (!db) return;
  await metric("view", String(articleId));
  if (userId)
    await db.$executeRaw`INSERT INTO foode.reads(day,user_id,article_id)
    VALUES (${dayKey()}::date,${userId},${BigInt(articleId)}) ON CONFLICT DO NOTHING`;
}

export async function updateProgress(
  tx: Tx,
  uid: bigint,
  id: bigint,
  page: number,
) {
  if (!Number.isSafeInteger(page) || page < 1) return false;
  const changed =
    await tx.$executeRaw`UPDATE browse_histories h SET progress=${page}::int FROM articles a
    WHERE h.user_id=${uid} AND h.article_id=${id} AND a.id=h.article_id AND a.status='PUBLISHED'
    AND ${page}<=a.image_count`;
  if (changed)
    await tx.$executeRaw`UPDATE foode.reads r SET finished=true FROM articles a
    WHERE r.user_id=${uid} AND r.article_id=${id} AND r.day=${dayKey()}::date
      AND a.id=r.article_id AND a.image_count=${page}`;
  return !!changed;
}
