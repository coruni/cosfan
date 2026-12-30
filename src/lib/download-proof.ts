export const DIFFICULTY = 19;

export function isDownloadChallenge(value: unknown): value is { id: string; difficulty: number } {
  if (!value || typeof value !== 'object') return false;
  const { id, difficulty } = value as Record<string, unknown>;
  return typeof id === 'string' && /^[a-f0-9]{40}$/.test(id) &&
    typeof difficulty === 'number' && Number.isInteger(difficulty) && difficulty >= 1 && difficulty <= 32;
}

export function meetsTarget(hash: Uint8Array, bits: number) {
  const prefix = new DataView(hash.buffer, hash.byteOffset).getUint32(0);
  return Math.clz32(prefix) >= bits;
}
