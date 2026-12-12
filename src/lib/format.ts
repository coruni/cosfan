import type { Locale } from './i18n';

const LOCALE_MAP: Record<Locale, string> = { zh: 'zh-CN', en: 'en-US' };

export function formatDate(value: string | Date | null | undefined, locale: Locale): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(LOCALE_MAP[locale], {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

export function formatDateLong(value: string | Date | null | undefined, locale: Locale): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(LOCALE_MAP[locale], {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/** 相对时间：3天前 / 3 days ago */
export function timeAgo(value: string | Date | null | undefined, locale: Locale): string {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';

  const diffSeconds = Math.floor((Date.now() - date.getTime()) / 1000);
  const minutes = Math.floor(diffSeconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (locale === 'en') {
    if (days > 0) return `${days} day${days > 1 ? 's' : ''} ago`;
    if (hours > 0) return `${hours} hour${hours > 1 ? 's' : ''} ago`;
    if (minutes > 0) return `${minutes} min${minutes > 1 ? 's' : ''} ago`;
    return 'just now';
  }

  if (days > 0) return `${days}天前`;
  if (hours > 0) return `${hours}小时前`;
  if (minutes > 0) return `${minutes}分钟前`;
  return '刚刚';
}

export function formatPrice(
  value: string | number | null | undefined,
  locale: Locale,
): string {
  const num = Number(value ?? 0);
  if (Number.isNaN(num)) return '0';
  return locale === 'zh' ? `${num}` : `${num}`;
}

export function formatNumber(value: number, locale: Locale): string {
  return new Intl.NumberFormat(LOCALE_MAP[locale]).format(value);
}

/** 大数字缩写：1.2万 / 12k */
export function compactNumber(value: number, locale: Locale): string {
  if (locale === 'en') {
    return new Intl.NumberFormat('en-US', { notation: 'compact' }).format(value);
  }
  if (value >= 10_000) return `${(value / 10_000).toFixed(1).replace(/\.0$/, '')}万`;
  return String(value);
}
