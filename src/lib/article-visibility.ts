import type { Prisma } from '@/generated/prisma/client';

export const SFW_ARTICLE = {
  isNsfw: false,
  OR: [{ coserId: null }, { coser: { is: { nsfwAllArticles: false } } }],
} satisfies Prisma.ArticleWhereInput;

export const NSFW_ARTICLE = {
  OR: [{ isNsfw: true }, { coser: { is: { nsfwAllArticles: true } } }],
} satisfies Prisma.ArticleWhereInput;

export const PUBLIC_ARTICLE = {
  status: 'PUBLISHED',
  ...SFW_ARTICLE,
  listRequireLogin: false,
  requireLogin: false,
  requireFollow: false,
  requirePayment: false,
  requireMembership: false,
} satisfies Prisma.ArticleWhereInput;

export const articleIndexabilitySelect = {
  status: true,
  isNsfw: true,
  coser: { select: { nsfwAllArticles: true } },
  listRequireLogin: true,
  requireLogin: true,
  requireFollow: true,
  requirePayment: true,
  requireMembership: true,
} satisfies Prisma.ArticleSelect;

type ArticleIndexability = Prisma.ArticleGetPayload<{ select: typeof articleIndexabilitySelect }>;

export function isPublicArticle(article: ArticleIndexability | null): boolean {
  return article?.status === PUBLIC_ARTICLE.status && !isArticleNsfw(article)
    && !article.listRequireLogin && !article.requireLogin && !article.requireFollow
    && !article.requirePayment && !article.requireMembership;
}

export function isArticleNsfw(article: {
  isNsfw?: boolean | null;
  coser?: { nsfwAllArticles?: boolean | null } | null;
}): boolean {
  return article.isNsfw === true || article.coser?.nsfwAllArticles === true;
}
