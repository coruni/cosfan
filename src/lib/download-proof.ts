export const DIFFICULTY = 19;

export function meetsTarget(hash: Uint8Array, bits: number) {
  const prefix = new DataView(hash.buffer, hash.byteOffset).getUint32(0);
  return Math.clz32(prefix) >= bits;
}
