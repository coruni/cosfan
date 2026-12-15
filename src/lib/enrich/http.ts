import { env } from '../env';

/** 外部资料补全失败（超时、HTTP 错误、未匹配到候选等） */
export class EnrichError extends Error {
  readonly source: string;

  constructor(message: string, source = 'enrich') {
    super(message);
    this.name = 'EnrichError';
    this.source = source;
  }
}

/**
 * 统一的 JSON 请求：固定超时、可选 UA、错误信息带上来源。
 * 外部 API 不可达时快速失败，避免把整条发布流程拖住。
 */
export async function fetchJson<T>(
  url: string,
  init: RequestInit = {},
  options: { timeoutMs?: number; source?: string } = {},
): Promise<T> {
  const timeout = options.timeoutMs ?? env.enrich.timeoutMs;
  const source = options.source ?? 'enrich';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(init.headers ?? {}),
      },
    });

    if (!response.ok) {
      throw new EnrichError(`HTTP ${response.status}`, source);
    }
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof EnrichError) throw error;
    if ((error as { name?: string })?.name === 'AbortError') {
      throw new EnrichError(`请求超时（${timeout}ms）`, source);
    }
    throw new EnrichError(error instanceof Error ? error.message : String(error), source);
  } finally {
    clearTimeout(timer);
  }
}

/** 名称匹配用的归一化：去空白、小写、全角括号转半角 */
export function normalizeName(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[（(]/g, '(')
    .replace(/[）)]/g, ')')
    .replace(/\s+/g, '');
}

/** 名称命中：完全相等优先，其次包含（处理「甘雨（原神）」这类后缀） */
export function nameMatches(candidate: unknown, needle: string): boolean {
  const value = normalizeName(candidate);
  if (!value || !needle) return false;
  return value === needle;
}

/**
 * 名称互相包含。用于「进击的巨人」↔「进击的巨人 最终季」这类带后缀的情况。
 *
 * 反向包含（候选名被 needle 包含）加最小长度限制：否则候选名只剩一两个字时
 * 会误命中任何长名字（如「神」命中「原神」）。
 */
export function nameContains(candidate: unknown, needle: string): boolean {
  const value = normalizeName(candidate);
  if (!value || !needle) return false;
  if (value.includes(needle)) return true;
  return value.length >= MIN_CONTAIN_LENGTH && needle.includes(value);
}

/** 反向包含时候选名的最短长度，避免单字误匹配 */
const MIN_CONTAIN_LENGTH = 3;

/** 把 Bangumi / AniList 返回的 HTML 简介转成纯文本 */
export function stripHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
