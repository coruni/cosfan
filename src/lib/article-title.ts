export function normalizeNewArticleTitle(title: string): string {
  return title.replace(/_+/g, ' ').trim();
}
