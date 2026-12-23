/** 多词英文名保留空格，别名按行存储。 */
export function mergeAliases(name: string, ...values: unknown[]): string {
  const key = (s: string) => s.normalize('NFKC').replace(/[\s_]+/g, ' ').trim().toLowerCase();
  const seen = new Set([key(name), '']);
  const result: string[] = [];
  for (const value of values.flat()) {
    if (typeof value !== 'string') continue;
    for (const raw of value.split(/[\n,，;；、]+/)) {
      const alias = raw.trim();
      const normalized = key(alias);
      if (alias.length > 120 || seen.has(normalized)) continue;
      seen.add(normalized);
      result.push(alias);
    }
  }
  return result.join('\n');
}
