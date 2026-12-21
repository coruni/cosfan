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

/** Call after committing an article change and invalidating its public cache. */
export async function submitIndexNowArticle(articleId: bigint): Promise<void> {
  try {
    const site = URL.parse(SITE_URL);
    if (!site || !['http:', 'https:'].includes(site.protocol) || LOCAL_HOSTS.has(site.hostname)) return;

    const key = await loadIndexNowKey();
    if (!key) return;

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
