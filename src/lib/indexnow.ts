import type { Prisma } from '@/generated/prisma/client';
import { articleIndexabilitySelect, isPublicArticle } from './article-visibility';
import { articleModerationUrls } from './moderation/urls';
import { LOCALES, ROUTES, SITE_URL } from './constants';
import { getDb } from './db/client';
import { localizePath } from './i18n';
import { absoluteUrl } from './seo';

const ENDPOINT = 'https://api.indexnow.org/indexnow';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

export function isIndexNowKey(value: string): boolean {
  return /^[A-Za-z0-9-]{8,128}$/.test(value);
}

/** The key is served at its root verification URL and omitted from public site config. */
export async function loadIndexNowKey(): Promise<string | null> {
  const db = getDb();
  if (!db) return null;

  const rows = await db.config.findMany({
    where: { key: { in: ['seo_indexnow_enabled', 'seo_indexnow_key'] } },
    select: { key: true, value: true },
  });
  const enabled = rows.find(({ key }) => key === 'seo_indexnow_enabled')?.value;
  if (enabled !== 'true' && enabled !== '1') return null;

  const key = rows.find(({ key }) => key === 'seo_indexnow_key')?.value?.trim();
  return key && isIndexNowKey(key) ? key : null;
}

export const indexNowArticleSelect = {
  ...articleIndexabilitySelect,
  id: true,
  cover: true,
  images: { select: { url: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] },
  moderationJobs: {
    orderBy: { id: 'desc' }, take: 1,
    select: { id: true, status: true, result: true },
  },
} satisfies Prisma.ArticleSelect;

type IndexNowArticle = Prisma.ArticleGetPayload<{ select: typeof indexNowArticleSelect }>;

/** Only the newest completed review of the current cover and gallery is authoritative. */
export function readyForIndexNow(article: IndexNowArticle | null, jobId?: bigint): boolean {
  if (!article || !isPublicArticle(article)) return false;
  const urls = articleModerationUrls(article);
  const latest = article.moderationJobs[0];
  if (jobId !== undefined && latest?.id !== jobId) return false;
  if (!latest) return urls.length === 0;
  if (latest.status !== 'DONE') return false;
  if (urls.length === 0) return true;
  try {
    const snapshot = JSON.parse(latest.result ?? 'null');
    return snapshot?.imageCount === urls.length && Array.isArray(snapshot.images)
      && snapshot.images.length === urls.length
      && urls.every((url, i) => snapshot.images[i]?.ok === true && snapshot.images[i].url === url);
  } catch {
    return false;
  }
}

export function submitIndexNowArticle(articleId: bigint, jobId?: bigint): Promise<void> {
  return sendIndexNow(articleId, async () => {
    const db = getDb();
    if (!db) return false;
    const current = await db.article.findUnique({ where: { id: articleId }, select: indexNowArticleSelect });
    return readyForIndexNow(current, jobId);
  });
}

// Deleted URLs can only be evaluated against their last committed state.
export function submitIndexNowDeletion(article: IndexNowArticle): Promise<void> {
  return sendIndexNow(article.id, async () => readyForIndexNow(article));
}

async function sendIndexNow(articleId: bigint, eligible: () => Promise<boolean>): Promise<void> {
  try {
    const site = URL.parse(SITE_URL);
    if (!site || !['http:', 'https:'].includes(site.protocol) || LOCAL_HOSTS.has(site.hostname)) return;

    const key = await loadIndexNowKey();
    if (!key || !await eligible()) return;

    const path = ROUTES.ARTICLE(articleId.toString());
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        host: site.hostname,
        key,
        keyLocation: absoluteUrl(`/${key}.txt`),
        urlList: LOCALES.map(locale => absoluteUrl(localizePath(path, locale))),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) console.warn(`[indexnow] Article ${articleId} submission returned HTTP ${response.status}`);
    await response.body?.cancel();
  } catch (error) {
    console.warn(`[indexnow] Article ${articleId} submission failed`, error instanceof Error ? error.name : 'UnknownError');
  }
}
