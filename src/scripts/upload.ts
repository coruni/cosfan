/**
 * 图片上传（后台共用）。
 *
 * 由 `admin-form.ts`（通用 CRUD 弹窗的 [data-upload-for]）
 * 与 `article-form.ts`（文章表单的图集 / 封面）共用，避免两份 fetch 逻辑漂移。
 *
 * 上传前先在浏览器里预压缩（见 ./image-preprocess）：
 * 15MB 的原图先在本地转成几百 KB 的 WebP 再走网络，弱网上传速度提升一个数量级。
 * 服务端拿到后仍会统一转 AVIF 落盘。
 */
import { preprocessImage } from './image-preprocess';

const UPLOAD_URL = '/api/upload';

export interface UploadResult {
  ok: boolean;
  urls: string[];
  message?: string;
}

/** 逐个上传文件，返回成功的 URL 列表（失败的已抛出提示，不中断剩余文件） */
export async function uploadFiles(
  files: FileList | File[],
  onError?: (message: string) => void,
): Promise<UploadResult> {
  const urls: string[] = [];
  let lastMessage: string | undefined;

  for (const source of Array.from(files)) {
    // 先在本地压缩（失败自动回退原文件），再上传
    let file = source;
    try {
      const pre = await preprocessImage(source);
      file = pre.file;
    } catch {
      /* 预压缩失败不挡上传 */
    }

    const formData = new FormData();
    formData.append('file', file);

    try {
      const response = await fetch(UPLOAD_URL, {
        method: 'POST',
        body: formData,
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      });
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; url?: string; message?: string }
        | null;

      if (payload?.ok && payload.url) {
        urls.push(payload.url);
      } else {
        lastMessage = payload?.message ?? '';
        if (lastMessage) onError?.(lastMessage);
      }
    } catch {
      lastMessage = '';
      onError?.('');
    }
  }

  return { ok: urls.length > 0, urls, message: lastMessage };
}

/** 弹出一个文件选择器，返回用户选择的文件（取消则返回空数组） */
export function pickFiles(accept = 'image/*', multiple = false): Promise<File[]> {
  return new Promise((resolve) => {
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = accept;
    picker.multiple = multiple;

    // 用户取消时不会触发 change，靠 focus 回焦 + 短延迟判定为空
    picker.addEventListener('change', () => resolve(Array.from(picker.files ?? [])));
    picker.addEventListener('cancel', () => resolve([]));

    picker.click();
  });
}