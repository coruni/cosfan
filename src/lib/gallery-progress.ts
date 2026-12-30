/** Only page numbers are stored. Image URLs and access decisions stay on the server. */
export function readProgress(key: string): Record<string, number> {
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Object.fromEntries(rows.filter(([id, page]: [string, number]) =>
      /^\d+$/.test(id) && Number.isSafeInteger(page) && page > 1,
    ));
  } catch {
    return {};
  }
}

export function saveProgress(key: string, id: string, page: number) {
  try {
    const rows: [string, number][] = JSON.parse(localStorage.getItem(key) ?? '[]');
    const next = rows.filter(([article]) => article !== id);
    if (page > 1) next.unshift([id, page]);
    localStorage.setItem(key, JSON.stringify(next.slice(0, 50)));
  } catch {
    // Browsing should still work when storage is unavailable.
  }
}
