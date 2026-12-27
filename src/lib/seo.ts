import { SITE_URL } from './constants';
import type { SiteConfig } from './validation/models';
import type { Locale } from './i18n';

export interface SeoInput {
  title: string;
  description?: string;
  keywords?: string[];
  canonical?: string;
  image?: string;
  type?: 'website' | 'article' | 'profile';
  locale?: Locale;
  publishedTime?: string;
  authors?: string[];
  noIndex?: boolean;
  adult?: boolean;
}

export interface SeoResult {
  title: string;
  description: string;
  keywords: string;
  canonical: string;
  image: string;
  type: string;
  locale: string;
  siteName: string;
  publishedTime?: string;
  authors?: string[];
  noIndex: boolean;
  adult?: boolean;
}

export function absoluteUrl(path: string, baseUrl = SITE_URL): string {
  const cleanBase = baseUrl.replace(/\/$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

export function truncateDescription(text: string, maxLength = 155): string {
  const clean = text.trim().replace(/\s+/gu, ' ');
  const chars = Array.from(clean);
  if (chars.length <= maxLength) return clean;
  if (maxLength <= 3) return '.'.repeat(Math.max(0, maxLength));
  const head = chars.slice(0, maxLength - 3);
  const space = head.lastIndexOf(' ');
  // 中英文混排时不回退到距离截断点很远的空格。
  const end = space >= head.length * 0.8 ? space : head.length;
  return head.slice(0, end).join('').trimEnd() + '...';
}

export function buildSeo(input: SeoInput, config: SiteConfig | null): SeoResult {
  const siteName = config?.site_name ?? '';
  const fallbackDescription = config?.site_description ?? '';
  const title = input.title || siteName;
  const description = truncateDescription(input.description?.trim() || fallbackDescription);
  const imagePath = input.image || config?.site_logo || '/og-image.png';
  const resolvedImage = URL.canParse(imagePath, SITE_URL) ? new URL(imagePath, SITE_URL) : null;
  const image = resolvedImage && ['http:', 'https:'].includes(resolvedImage.protocol)
    ? resolvedImage.href : absoluteUrl('/og-image.png');
  const canonical = input.canonical ? absoluteUrl(input.canonical) : SITE_URL;
  const keywords = (input.keywords ?? [])
    .flatMap((k) => k.split(','))
    .map((k) => k.trim())
    .filter(Boolean)
    .join(',');

  // 标题里已经带站点名时不再追加，避免出现 "CosFan | 副标题 | CosFan"
  const needsSuffix = Boolean(siteName) && title !== siteName && !title.includes(siteName);

  return {
    title: needsSuffix ? `${title} | ${siteName}` : title,
    description,
    keywords,
    canonical,
    image,
    type: input.type ?? 'website',
    locale: input.locale === 'en' ? 'en_US' : 'zh_CN',
    siteName,
    publishedTime: input.publishedTime,
    authors: input.authors,
    noIndex: Boolean(input.noIndex || input.adult),
    adult: input.adult,
  };
}

/** 首页关键词合并：站点关键词 + 首页关键词 + 长尾词 */
export function mergeKeywords(...groups: Array<string | null | undefined>): string[] {
  return groups
    .filter((group): group is string => Boolean(group))
    .flatMap((group) => group.split(','))
    .map((k) => k.trim())
    .filter(Boolean);
}

export type JsonLd = Record<string, unknown>;

export function organizationJsonLd(config: SiteConfig | null, url = SITE_URL): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: config?.site_name ?? '',
    url,
    description: config?.site_description ?? '',
    logo: config?.site_logo ?? absoluteUrl('/icon-192.png', url),
  };
}

export function websiteJsonLd(config: SiteConfig | null, url = SITE_URL): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: config?.site_name ?? '',
    url,
    description: config?.site_description ?? '',
    potentialAction: {
      '@type': 'SearchAction',
      target: `${url}/search?q={search_term_string}`,
      'query-input': 'required name=search_term_string',
    },
  };
}

export function breadcrumbJsonLd(items: Array<{ name: string; url: string }>): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

export function articleJsonLd(input: {
  title: string;
  description: string;
  url: string;
  images?: string[];
  datePublished?: string;
  dateModified?: string;
  authorName?: string;
  publisherName?: string;
  publisherLogo?: string;
  language?: string;
  work?: { name: string; url?: string };
  character?: { name: string };
  coser?: { name: string; url?: string };
}): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: input.title,
    description: input.description,
    url: input.url,
    mainEntityOfPage: input.url,
    inLanguage: input.language,
    image: input.images && [...new Set(input.images
      .filter(src => (src.startsWith('/') || /^https?:\/\//i.test(src)) && URL.canParse(src, input.url))
      .map(src => new URL(src, input.url).href))],
    about: input.work || input.character ? [
      ...(input.work ? [{ '@type': 'CreativeWork', ...input.work }] : []),
      ...(input.character ? [{ '@type': 'Thing', ...input.character }] : []),
    ] : undefined,
    mentions: input.coser ? { '@type': 'Person', ...input.coser } : undefined,
    datePublished: input.datePublished,
    dateModified: input.dateModified || input.datePublished,
    author: input.authorName
      ? { '@type': 'Person', name: input.authorName }
      : undefined,
    publisher: {
      '@type': 'Organization',
      name: input.publisherName ?? '',
      logo: input.publisherLogo
        ? { '@type': 'ImageObject', url: input.publisherLogo }
        : undefined,
    },
  };
}

export function personJsonLd(input: {
  name: string;
  url: string;
  image?: string;
  description?: string;
}): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'Person',
    name: input.name,
    url: input.url,
    image: input.image,
    description: input.description,
  };
}
