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

export function isPageVisit(request: Request, path: string): boolean {
  if (request.method !== 'GET') return false;
  if (!/^\/(?:$|(?:discover|search|vip|privacy-policy|user-agreement)\/?$|(?:cosers|parody)(?:\/\d+)?\/?$|article\/\d+\/?$)/.test(path)) return false;
  const headers = request.headers;
  if (/prefetch|prerender/i.test(`${headers.get('purpose') ?? ''} ${headers.get('sec-purpose') ?? ''}`)) return false;
  const agent = headers.get('user-agent');
  return Boolean(agent && !/bot|crawler|spider|slurp|preview|headless|curl\/|wget\//i.test(agent));
}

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
