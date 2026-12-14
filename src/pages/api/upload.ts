import type { APIContext } from 'astro';
import { json, requestLocale } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { uploadFile } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { enqueueBake } from '@/lib/media';

export const prerender = false;

/**
 * 图片上传：表单 file → 落盘（本地 / S3）→ 返回可直接使用的 url。
 *
 * 落盘后按需排队生成烘焙模糊图（见 `ensureBakedIfNeeded`）：只有「库里还没有
 * 这张图的烘焙图」且「满足站点烘焙设置（阈值 + 暴露等级）」时才处理；
 * 队列在后台跑，不拖慢上传响应，失败也不影响上传结果。
 */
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

  void enqueueBake(result.url);

  return json({ ok: true, url: result.url });
}
