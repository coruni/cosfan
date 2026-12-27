export const fields = ['coser', 'work', 'character'] as const;

export function parseReviewIds(body: Record<string, unknown>) {
  const ids = fields.map(field => body[field]);
  if (ids.some(id => id !== null && (typeof id !== 'string' || !/^[1-9]\d{0,17}$/.test(id)))) return null;
  const [coserId, workId, characterId] = ids.map(id => id === null ? null : BigInt(String(id)));
  return { coserId, workId, characterId };
}

export function workMatches(workId: bigint | null, character: { workId: bigint | null } | null) {
  return character !== null && character.workId === workId;
}

export function reviewUpdate(ids: NonNullable<ReturnType<typeof parseReviewIds>>, publish: unknown) {
  return publish === true ? { ...ids, status: 'PUBLISHED' } : ids;
}
