import type { APIContext } from 'astro';
import { createTranslator, type Locale, type Translator } from './i18n';
import { getSession } from './auth/context';
import { localeFromContext, pathnameOf } from './auth/context';
import { getPublicConfig } from './api/endpoints';
import type { Session } from './auth/session';
import { buildSeo, type SeoInput } from './seo';
import type { SiteConfig } from './validation/models';

export interface PageContext {
  locale: Locale;
  t: Translator;
  session: Session;
  config: SiteConfig | null;
  /** 不带语言前缀的路径，例如 /article/1 */
  pathname: string;
  /** 构造 SEO 元信息 */
  seo: (input: SeoInput) => ReturnType<typeof buildSeo>;
}

/**
 * 所有页面共享的上下文装配：
 * 语言、翻译函数、会话、站点配置、SEO 构造器。
 */
export async function pageContext(context: APIContext): Promise<PageContext> {
  const locale = localeFromContext(context);
  const t = createTranslator(locale);
  const [session, config] = await Promise.all([getSession(context), getPublicConfig()]);
  const pathname = pathnameOf(context);

  return {
    locale,
    t,
    session,
    config,
    pathname,
    seo: (input) => buildSeo({ ...input, locale }, config),
  };
}

/** 解析查询参数为整数 */
export function intParam(url: URL, key: string, fallback: number): number {
  const raw = url.searchParams.get(key);
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
