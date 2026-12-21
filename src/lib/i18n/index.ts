import zh from '../../messages/zh.json' with { type: 'json' };
import en from '../../messages/en.json' with { type: 'json' };
import { DEFAULT_LOCALE, LOCALES, type Locale } from '../constants';

type Messages = Record<string, unknown>;

const MESSAGES: Record<Locale, Messages> = {
  zh: zh as Messages,
  en: en as Messages,
};

export type TranslateValues = Record<string, string | number | undefined>;

export type Translator = (key: string, values?: TranslateValues) => string;

function lookup(messages: Messages, key: string): unknown {
  return key.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, messages);
}

/**
 * 简易插值：支持 {name} 与 {count} 占位符。
 * 缺失 key 时依次回退：当前语言 → 中文 → key 本身。
 */
function interpolate(template: string, values?: TranslateValues): string {
  if (!values) return template;
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = values[name];
    return value === undefined ? `{${name}}` : String(value);
  });
}

export function createTranslator(locale: Locale): Translator {
  const primary = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
  const fallback = MESSAGES[DEFAULT_LOCALE];

  return (key, values) => {
    const raw = lookup(primary, key) ?? lookup(fallback, key);
    if (typeof raw === 'string') return interpolate(raw, values);
    if (raw === undefined) {
      if (import.meta.env.DEV) console.warn(`[i18n] 缺失翻译: ${key}`);
      return key;
    }
    return String(raw);
  };
}

/** 取某个命名空间下的完整对象（用于列表渲染） */
export function getNamespace(locale: Locale, namespace: string): Record<string, unknown> {
  const value = lookup(MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE], namespace);
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

export function normalizeLocale(value: string | undefined | null): Locale {
  return LOCALES.includes(value as Locale) ? (value as Locale) : DEFAULT_LOCALE;
}

/** 给路径加语言前缀（中文默认无前缀） */
export function localizePath(path: string, locale: Locale): string {
  if (locale === DEFAULT_LOCALE) return path;
  if (path === '/') return `/${locale}`;
  return `/${locale}${path.startsWith('/') ? path : `/${path}`}`;
}

/** 去掉路径中的语言前缀 */
export function stripLocale(pathname: string): string {
  const match = pathname.match(/^\/(zh|en)(\/.*)?$/);
  if (!match) return pathname || '/';
  return match[2] || '/';
}

/** 把查询参数对象拼成 URL（自动跳过空值） */
export function withQuery(
  path: string,
  query: Record<string, string | number | undefined | null>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export { LOCALES, DEFAULT_LOCALE };
export type { Locale };
