/** 待审图片集合：封面 + 图集（去重，不再截断；分批由调用方控制） */
export function articleModerationUrls(article: {
  cover: string | null;
  images: Array<{ url: string }>;
}): string[] {
  const urls: string[] = [];
  if (article.cover) urls.push(article.cover);
  for (const img of article.images) if (img.url) urls.push(img.url);
  return [...new Set(urls)];
}
