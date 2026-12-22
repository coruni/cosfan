import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { isIngestAuthorized } from '@/lib/ingest/auth';
import { saveUpload } from '@/lib/api/endpoints';

export const prerender = false;

/**
 * 采集工具上传端点：POST /api/ingest/upload
 *
 * 表单字段 `file`，返回可直接写进图集的 url。
 * 与 /api/upload 的区别只是鉴权方式（token 而非登录会话），
 * 落盘逻辑完全复用 saveUpload，目录与大小限制一致。
 */
export async function POST(context: APIContext): Promise<Response> {
  if (!(await isIngestAuthorized(context.request))) {
    return json({ ok: false, message: '未授权' }, 401);
  }

  let formData: FormData;
  try {
    formData = await context.request.formData();
  } catch {
    return json({ ok: false, message: '请求格式错误' }, 422);
  }

  const file = formData.get('file');
  if (!(file instanceof File) || file.size === 0) {
    return json({ ok: false, message: '缺少文件' }, 422);
  }

  if (/\.gif$/i.test(file.name) || file.type.toLowerCase() === 'image/gif' ||
      /^GIF8[79]a$/.test(await file.slice(0, 6).text())) {
    return json({ ok: false, message: '图集不接收 GIF' }, 422);
  }

  const result = await saveUpload(file);
  if (!result.ok || !result.url) {
    return json({ ok: false, message: result.message ?? '上传失败' }, 400);
  }

  return json({ ok: true, url: result.url });
}
