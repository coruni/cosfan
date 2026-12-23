import type { Prisma } from '@/generated/prisma/client';

export function searchTerms(query: string): string[] {
  const terms = query.trim().toLowerCase().split(/[\s_＿]+/u).filter(Boolean);
  // 限制单个请求展开的关联条件数量。
  if (!terms.length || terms.length > 8) return [query.trim().toLowerCase()];
  return [...new Set(terms)];
}

function contains(term: string) {
  return { contains: term.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' as const };
}

function names(term: string) {
  const match = contains(term);
  return [{ name: match }, { aliases: match }];
}

export function workSearch(query: string): Prisma.WorkWhereInput {
  return { AND: searchTerms(query).map(term => ({ OR: names(term) })) };
}

export function characterSearch(query: string): Prisma.CharacterWhereInput {
  const terms = searchTerms(query);
  return {
    // 至少一个词要命中角色，单搜作品名时不列出整个角色库。
    OR: terms.flatMap(names),
    ...(terms.length > 1 && {
      AND: terms.map(term => ({ OR: [...names(term), { work: { is: { OR: names(term) } } }] })),
    }),
  };
}

export function articleSearch(query: string): Prisma.ArticleWhereInput {
  return {
    AND: searchTerms(query).map(term => {
      const match = contains(term);
      return { OR: [
        { title: match }, { summary: match },
        { coser: { is: { name: match } } },
        { work: { is: { OR: names(term) } } },
        { character: { is: { OR: names(term) } } },
        { tags: { some: { tag: { name: match } } } },
      ] };
    }),
  };
}
