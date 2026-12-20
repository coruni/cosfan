import type { Prisma } from '@/generated/prisma/client';
import { SFW_ARTICLE } from './article-visibility';
import { getPublicConfig } from './api/endpoints';
import { getDb } from './db/client';
import { localizePath } from './i18n';
import { absoluteUrl } from './seo';

const pageSize = 5_000;
const namespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const publicArticle: Prisma.ArticleWhereInput = {
  status: 'PUBLISHED',
  ...SFW_ARTICLE,
  listRequireLogin: false,
  requireLogin: false,
  requireFollow: false,
  requirePayment: false,
  requireMembership: false,
};
const publicListing = { status: 'ENABLED', articles: { some: publicArticle } };

export async function publicDirectoryPages() {
  const config = await getPublicConfig();
  if (config?.content_list_require_login) return [];
  return [
    { path: '/', name: '首页', description: '站点公开内容入口' },
    { path: '/discover', name: '发现图集', description: '浏览公开 Cosplay 图集' },
    { path: '/cosers', name: 'Coser 目录', description: '按 Coser 浏览图集' },
    { path: '/parody', name: '作品目录', description: '按原作和角色浏览图集' },
  ];
}

export async function sitemapSections(): Promise<string[]> {
  const db = getDb();
  if (!db) return ['pages'];
  const directory = await publicDirectoryPages();
  const [articles, cosers, works] = await Promise.all([
    db.article.count({ where: publicArticle }),
    directory.length ? db.category.count({ where: publicListing }) : 0,
    directory.length ? db.work.count({ where: publicListing }) : 0,
  ]);
  return [
    'pages',
    ...sections('articles', articles),
    ...sections('cosers', cosers),
    ...sections('works', works),
  ];
}

function sections(name: string, total: number) {
  return Array.from({ length: Math.ceil(total / pageSize) }, (_, i) => `${name}-${i + 1}`);
}

export async function sitemapPaths(section: string): Promise<string[] | null> {
  if (section === 'pages') {
    const directory = await publicDirectoryPages();
    return [...directory.map(({ path }) => path), '/privacy-policy', '/user-agreement'];
  }

  const match = /^(articles|cosers|works)-([1-9]\d*)$/.exec(section);
  const db = getDb();
  if (!match || !db) return null;
  const [kind, page] = [match[1], Number(match[2])];
  const skip = (page - 1) * pageSize;
  if (!Number.isSafeInteger(skip) || skip > 2_000_000_000) return null;

  const options = { skip, take: pageSize, orderBy: { id: 'asc' as const }, select: { id: true } };
  if (kind === 'articles') {
    const rows = await db.article.findMany({ ...options, where: publicArticle });
    return rows.length ? rows.map(row => `/article/${row.id}`) : null;
  }
  if (!(await publicDirectoryPages()).length) return null;
  if (kind === 'cosers') {
    const rows = await db.category.findMany({ ...options, where: publicListing });
    return rows.length ? rows.map(row => `/cosers/${row.id}`) : null;
  }
  const rows = await db.work.findMany({ ...options, where: publicListing });
  return rows.length ? rows.map(row => `/parody/${row.id}`) : null;
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function sitemapIndex(sections: string[]): string {
  const items = sections.map(section => `<sitemap><loc>${escapeXml(absoluteUrl(`/sitemaps/${section}.xml`))}</loc></sitemap>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="${namespace}">\n${items.join('\n')}\n</sitemapindex>\n`;
}

export function sitemapUrlset(paths: string[]): string {
  const items = paths.flatMap(path => {
    const zh = escapeXml(absoluteUrl(localizePath(path, 'zh')));
    const en = escapeXml(absoluteUrl(localizePath(path, 'en')));
    const alternates = `<xhtml:link rel="alternate" hreflang="zh-CN" href="${zh}"/>`
      + `<xhtml:link rel="alternate" hreflang="en" href="${en}"/>`
      + `<xhtml:link rel="alternate" hreflang="x-default" href="${zh}"/>`;
    return [zh, en].map(url => `<url><loc>${url}</loc>${alternates}</url>`);
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${namespace}" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${items.join('\n')}\n</urlset>\n`;
}

export function sitemapResponse(xml: string): Response {
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=120' },
  });
}
