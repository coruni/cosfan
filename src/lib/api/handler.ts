import type { APIContext } from 'astro';
import { createTranslator } from '../i18n';
import { DEFAULT_LOCALE, LOCALES, type Locale } from '../constants';

export interface ApiPayload {
  ok?: boolean;
  message?: string;
  redirect?: string;
  errors?: Record<string, string>;
  [key: string]: unknown;
}

/** 统一 JSON 响应 */
export function json(payload: ApiPayload, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

/** 当前请求语言（来自中间件） */
export function requestLocale(context: APIContext): Locale {
  const value = context.locals?.locale;
  return (LOCALES as readonly string[]).includes(value ?? '')
    ? (value as Locale)
    : DEFAULT_LOCALE;
}

/**
 * 表单语言：
 * 所有 AJAX 表单都提交到不带语言前缀的 /api/*，因此优先读取表单里的 locale 隐藏域，
 * 保证 /en 页面提交时仍返回英文错误文案。
 */
export function localeOf(context: APIContext, body?: Record<string, unknown>): Locale {
  const raw = typeof body?.locale === 'string' ? body.locale : undefined;
  if (raw && (LOCALES as readonly string[]).includes(raw)) return raw as Locale;
  return requestLocale(context);
}

/**
 * 请求体：兼容 JSON、表单与空 body。
 * 不因 Content-Type 不匹配而抛错——无 body 的探测请求按空对象处理，
 * 由各接口的鉴权/字段校验给出 401/422，而不是 500。
 */
export async function readBody(context: APIContext): Promise<Record<string, unknown>> {
  const contentType = context.request.headers.get('content-type') ?? '';

  if (contentType.includes('application/json')) {
    try {
      const parsed = (await context.request.json()) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  const isForm =
    contentType.includes('multipart/form-data') ||
    contentType.includes('application/x-www-form-urlencoded');

  if (isForm) {
    try {
      const formData = await context.request.formData();
      const out: Record<string, unknown> = {};
      for (const [key, value] of formData.entries()) {
        if (typeof value === 'string') out[key] = value;
      }
      return out;
    } catch {
      return {};
    }
  }

  // 未声明 Content-Type：尝试按文本解析 JSON 或 querystring
  try {
    const text = await context.request.text();
    if (!text) return {};
    if (text.trimStart().startsWith('{')) {
      const parsed = JSON.parse(text) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    }
    return Object.fromEntries(new URLSearchParams(text));
  } catch {
    return {};
  }
}

/**
 * 表单校验失败时把 Zod message（可能是 i18n key）翻译成当前语言，
 * 便于直接渲染到字段下方。
 * 未注册的文案（Zod 默认英文提示）统一换成通用提示，避免中文界面冒出英文。
 */
export function translateFieldErrors(
  context: APIContext,
  issues: Record<string, string>,
  locale?: Locale,
): Record<string, string> {
  const t = createTranslator(locale ?? requestLocale(context));
  const out: Record<string, string> = {};

  for (const [field, message] of Object.entries(issues)) {
    const translated = t(message);
    if (translated !== message) {
      out[field] = translated;
      continue;
    }
    // Zod 内置英文提示（expected string / Too small 等）→ 通用国际化文案
    out[field] = /^[A-Z]/.test(message) && /[a-z]/.test(message) ? t('validation.invalid') : message;
  }

  return out;
}

/** 布尔值兼容 HTML 表单（"on" / "true" / "1"） */
export function toBool(value: unknown): boolean {
  return value === true || value === 'true' || value === 'on' || value === '1';
}

/** 需要登录的 API：未登录返回 401 */
export async function requireAuth(context: APIContext) {
  const { getSession } = await import('../auth/context');
  const session = await getSession(context);
  if (!session.isAuthenticated) {
    return { session, response: json({ ok: false, message: 'unauthorized' }, 401) } as const;
  }
  return { session, response: null } as const;
}
