export const fields = ['coser', 'work', 'character'] as const;
type Field = typeof fields[number];
type Current = Record<Field, number | null> & { parent?: number | null; parentName?: string };
type Matches = Partial<Record<Field, { id: string; name: string }>>;

export function reviewMetadata(row: Current, matches: Matches, zh = true) {
  return fields.map(field => {
    const candidate = matches[field];
    const id = row[field];
    const issues: string[] = [];
    if (!id) issues.push(zh ? '未填写' : 'Missing');
    if (field === 'character' && row.parent && row.parent !== row.work) {
      issues.push((zh ? '所属作品：' : 'Belongs to: ') + (row.parentName || row.parent));
    }
    if (candidate && String(id) !== candidate.id) {
      issues.push((zh ? '标题推测：' : 'Suggested: ') + candidate.name);
    }
    const state = issues.length ? 'issue' : candidate ? 'match' : 'unknown';
    const label = issues.join(' · ') || (candidate
      ? (zh ? '匹配' : 'Matched')
      : (zh ? '待核对' : 'Unconfirmed'));
    return { field, state, label };
  });
}
