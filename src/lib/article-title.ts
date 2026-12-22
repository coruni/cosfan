export function normalizeNewArticleTitle(title: string): string {
  return title.replace(/[\s_＿]+/gu, ' ').trim();
}

/** 同一位置的长名字优先，多人或重名时交给用户选择。 */
function titleMatches<T extends { name: string }>(title: string, candidates: T[]): T[] {
  const text = normalizeNewArticleTitle(title).toLowerCase();
  const matches = candidates.flatMap(candidate => {
    const name = normalizeNewArticleTitle(candidate.name).toLowerCase();
    if (!name) return [];
    const spans = [];
    for (let start = text.indexOf(name); start >= 0; start = text.indexOf(name, start + 1)) {
      const end = start + name.length;
      if (/^[a-z0-9]/.test(name) && /[a-z0-9]/.test(text.charAt(start - 1))) continue;
      if (/[a-z0-9]$/.test(name) && /[a-z0-9]/.test(text.charAt(end))) continue;
      spans.push({ candidate, start, end });
    }
    return spans;
  });
  const distinct = new Set(matches.filter(m => !matches.some(other =>
    other.start <= m.start && other.end >= m.end && other.end - other.start > m.end - m.start
  )).map(m => m.candidate));
  return [...distinct];
}

export function matchTitleName<T extends { name: string }>(title: string, candidates: T[]): T | undefined {
  const matches = titleMatches(title, candidates);
  return matches.length === 1 ? matches[0] : undefined;
}

export interface TitleOption {
  id: string;
  name: string;
}

export function matchTitleRelations(
  title: string,
  works: TitleOption[],
  characters: (TitleOption & { workId: string | null; workName: string | null })[],
  selectedWorkId = '',
) {
  const matches = selectedWorkId ? [] : titleMatches(title, works);
  if (matches.length > 1) return {};
  let work = matches[0];
  const workId = selectedWorkId || work?.id;
  const character = matchTitleName(title, characters.filter(c => !workId || c.workId === workId));
  if (!workId && character?.workId && character.workName) {
    work = { id: character.workId, name: character.workName };
  }
  return { work, character };
}
