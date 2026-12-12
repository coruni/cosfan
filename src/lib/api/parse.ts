import type { z } from 'zod';

/**
 * 安全解析：解析失败时回退到宽松结果，绝不因字段漂移而白屏。
 * 本地数据层保留该能力：数据库里的脏数据不应让页面 500。
 */
export function parse<T>(schema: z.ZodType<T>, value: unknown, label: string, fallback: T): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  if (!result.success && value !== null && value !== undefined) {
    console.warn(`[db] ${label} 校验未通过，使用降级结果`, result.error.issues.slice(0, 3));
  }
  return fallback;
}
