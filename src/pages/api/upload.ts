import type { APIContext } from 'astro';
import { json, requestLocale } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { uploadFile } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { enqueueBake } from '@/lib/media';

export const prerender = false;

/**
 * 落盘并发上限：sharp 编码本身会开多线程，并发过高会吃满服务器 CPU / 内存，
 * 反而拖慢整体响应（并可能触发 Cloudflare 的 100s 源站超时）。
 */
const UPLOAD_CONCURRENCY = 3;

/**
 * 图片上传：一次请求可带多个 file → 逐个落盘（本地 / S3）→ 返回 url 列表。
 *
 * 前端图集是一次性把所有文件放进同一个 FormData 传上来的（见 scripts/upload.ts），
 * 所以这里用 getAll('file') 收全部。返回的 urls 与收到的文件顺序一致。
 * 同时保留 url（首个）以兼容仍按单文件读取的调用方。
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

  const files = formData
    .getAll('file')
    .filter((entry): entry is File => entry instanceof File && entry.size > 0);
  if (files.length === 0) {
    return json({ ok: false, message: t('validation.required') }, 422);
  }

  // 有界并发落盘：共享游标取任务，一张完成立刻接下一张，空出的连接不闲置。
  // 单个失败不中断其余；results 按索引回填，与输入文件等长且同序，
  // 成功项为 url、失败项为 null，前端据此精确知道哪一张失败。
  const results: Array<string | null> = new Array(files.length);
  let cursor = 0;
  let lastMessage: string | undefined;

  async function worker(): Promise<void> {
    while (cursor < files.length) {
      const i = cursor++;
      const file = files[i];
      const result = await uploadFile(file, session.auth);
      if (result.ok && result.url) {
        results[i] = result.url;
        void enqueueBake(result.url);
      } else {
        results[i] = null;
        lastMessage = result.message ?? t('toast.uploadFailed');
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(UPLOAD_CONCURRENCY, files.length) }, () => worker()),
  );

  const urls = results.filter((u): u is string => Boolean(u));
  if (urls.length === 0) {
    return json(
      { ok: false, results, urls, message: lastMessage ?? t('toast.uploadFailed') },
      400,
    );
  }

  // url 保留首个，兼容单文件调用方；urls / results 供批量调用方使用
  return json({ ok: true, url: urls[0], urls, results });
}
