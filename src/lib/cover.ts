/**
 * 文章封面统一取图：优先显式 cover，缺失时回退图集第一张（与首页一致）。
 *
 * 列表卡片、Coser 作品网格、下载页大图、推荐位等所有展示文章封面的地方
 * 都应走这里，避免某个页面漏掉回退逻辑导致「有图却显示占位符」。
 */
export interface CoverSource {
  cover?: string | null;
  images?: string[] | null;
}

export function articleCover(article: CoverSource | null | undefined): string {
  if (!article) return '';
  const explicit = typeof article.cover === 'string' ? article.cover.trim() : '';
  if (explicit) return explicit;
  const first = article.images?.find((url) => typeof url === 'string' && url.trim());
  return first ? first.trim() : '';
}
