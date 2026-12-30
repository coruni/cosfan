import { cached } from './cache';
import { createHash } from 'node:crypto';
import { getDb } from './db/client';

const dayMs = 86_400_000;
const offsetMs = 8 * 60 * 60 * 1_000;
const period = 14;

function reportingDay(now: Date): Date {
  const local = new Date(now.getTime() + offsetMs);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
}

export { isPageVisit } from './visit-filter';

let loggedFailure = false;

export async function recordPageVisit(deviceId: string, now = new Date()): Promise<void> {
  const db = getDb();
  if (!db || !deviceId || deviceId.length > 128) return;
  const day = reportingDay(now);
  // 每天使用不同标识，只用于当天去重。统计表不保存 IP 或原始设备标识。
  const visitor = createHash('sha256').update(day.toISOString()).update(deviceId).digest('hex');
  try {
    await db.siteVisitDaily.upsert({
      where: { day_visitor: { day, visitor } },
      create: { day, visitor },
      update: { views: { increment: 1 } },
    });
    loggedFailure = false;
  } catch (error) {
    if (!loggedFailure) console.warn('[stats] 记录访问失败', error);
    loggedFailure = true;
  }
}

export async function getTrafficStats(now = new Date()) {
  const today = reportingDay(now);
  return cached('stats:traffic:' + today.getTime(), 15, () => loadTrafficStats(today));
}

/** The latest visit per account/article is sufficient for rolling unique-reader counts. */
export async function getActiveReaders(now = new Date()) {
  const db = getDb();
  if (!db) return null;
  const start = reportingDay(now).getTime() - offsetMs;
  return cached('stats:readers:' + start, 60, async () => {
    try {
      const [counts] = await db.$queryRaw<{ today: number; week: number; month: number }[]>`
        SELECT count(*) FILTER (WHERE last_visit >= ${new Date(start)})::int AS today,
               count(*) FILTER (WHERE last_visit >= ${new Date(start - 6 * dayMs)})::int AS week,
               count(*)::int AS month
        FROM (
          SELECT user_id, max(h.created_at) AS last_visit FROM browse_histories h
          JOIN users u ON u.id = h.user_id AND u.status = 'ACTIVE'
          WHERE h.created_at >= ${new Date(start - 29 * dayMs)} AND h.created_at <= ${now}
          GROUP BY user_id
        ) readers
      `;
      return counts;
    } catch (error) {
      console.warn('[stats] 读取活跃账号失败', error);
      return null;
    }
  });
}

async function loadTrafficStats(today: Date) {
  const db = getDb();
  if (!db) return null;
  const start = today.getTime() - (period - 1) * dayMs;
  try {
    const rows = await db.siteVisitDaily.groupBy({
      by: ['day'],
      where: { day: { gte: new Date(start), lte: today } },
      _sum: { views: true },
      _count: { _all: true },
    });
    const byDay = new Map(rows.map(row => [row.day.getTime(), row]));
    return Array.from({ length: period }, (_, index) => {
      const time = start + index * dayMs;
      const row = byDay.get(time);
      return {
        day: new Date(time).toISOString().slice(0, 10),
        views: row?._sum.views ?? 0,
        visitors: row?._count._all ?? 0,
      };
    });
  } catch {
    return null;
  }
}

export async function getSiteStats() {
  return cached('stats:site', 15, loadSiteStats);
}

async function loadSiteStats() {
  const db = getDb();
  if (!db) return null;
  const [users, articles, works, orders, cosers, characters, images] = await Promise.all([
    db.user.count(),
    db.article.groupBy({ by: ['status'], _count: { _all: true } }),
    db.work.count(),
    db.order.count(),
    db.category.count(),
    db.character.count(),
    db.articleImage.count(),
  ]);
  return {
    users, works, orders, cosers, characters, images,
    articles: articles.reduce((sum, group) => sum + group._count._all, 0),
    published: articles.find(group => group.status === 'PUBLISHED')?._count._all ?? 0,
  };
}
