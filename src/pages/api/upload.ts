import type { APIContext } from 'astro';
import { json, requestLocale } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { uploadFile } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

/** 图片上传：表单 file → 上游 /upload/file → 返回可直接使用的 url */
export async function POST(context: APIContext): Promise<Response> {
  const t = createTranslator(requestLocale(context));
  const session = await getSession(context);

  if (!session.isAuthenticated) {
    return json({ ok: false, message: t('toast.loginFailed') }, 401);
  }

  let formData: FormData;
  try {
    formData = await context.request.formData();
  } catch {
    return json({ ok: false, message: t('validation.required') }, 422);
  }

  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return json({ ok: false, message: t('validation.required') }, 422);
  }

  const result = await uploadFile(file, session.auth);
  if (!result.ok || !result.url) {
    return json({ ok: false, message: t('toast.uploadFailed') }, 400);
  }

  return json({ ok: true, url: result.url });
}
