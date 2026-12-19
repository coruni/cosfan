/**
 * 对外接口的查询参数解析。
 * 全部是纯函数，非法值回退默认值或返回明确错误，不让脏参数打到数据库。
 */

export const DEFAULT_PAGE_SIZE = 24;
export const MAX_PAGE_SIZE = 100;

export interface Paging {
  page: number;
  limit: number;
}

export function parsePaging(searchParams: URLSearchParams, defaultLimit = DEFAULT_PAGE_SIZE): Paging {
  const rawPage = Number(searchParams.get('page') ?? '');
  const rawLimit = Number(searchParams.get('limit') ?? '');
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : defaultLimit;
  return { page, limit: Math.min(MAX_PAGE_SIZE, Math.max(1, limit)) };
}

/** 正整数 id；非法（非数字 / 0 / 负数 / 小数 / 超出安全整数）返回 null。 */
export function parseId(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** 可选整数参数，空值返回 undefined，非法值返回 NaN 便于上层报 400。 */
export function optionalInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  if (!/^\d+$/.test(raw.trim())) return NaN;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : NaN;
}

export function parseSortOrder(raw: string | null, fallback: 'asc' | 'desc'): 'asc' | 'desc' {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === 'asc' || value === 'ascending') return 'asc';
  if (value === 'desc' || value === 'descending') return 'desc';
  return fallback;
}

export function parseSortBy<T extends string>(
  raw: string | null,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = (raw ?? '').trim();
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** ISO / 常规日期时间解析；空返回 null，非法返回 'invalid'。 */
export function parseDateParam(raw: string | null): Date | null | 'invalid' {
  if (raw === null || raw.trim() === '') return null;
  const date = new Date(raw.trim());
  return Number.isNaN(date.getTime()) ? 'invalid' : date;
}
