import type { Prisma } from '@/generated/prisma/client';

export const SFW_ARTICLE = {
  isNsfw: false,
  OR: [{ coserId: null }, { coser: { is: { nsfwAllArticles: false } } }],
} satisfies Prisma.ArticleWhereInput;

export const NSFW_ARTICLE = {
  OR: [{ isNsfw: true }, { coser: { is: { nsfwAllArticles: true } } }],
} satisfies Prisma.ArticleWhereInput;

export function isArticleNsfw(article: {
  isNsfw?: boolean | null;
  coser?: { nsfwAllArticles?: boolean | null } | null;
}): boolean {
  return article.isNsfw === true || article.coser?.nsfwAllArticles === true;
}
