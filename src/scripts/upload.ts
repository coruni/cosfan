/**
 * 图片上传（后台/前台共用）。
 *
 * 由 `admin-form.ts`（通用 CRUD 弹窗的 [data-upload-for]）、
 * `article-form.ts`（文章表单的图集 / 封面）与 `upload-progress` 面板共用，
 * 避免多份 fetch 逻辑漂移。
 *
 * 三段耗时，全程有进度反馈（否则用户会以为点了没反应）：
 *   1. compress —— 浏览器里先按原格式压小（见 ./image-preprocess）
 *   2. upload   —— 走网络，有真实百分比（XMLHttpRequest 才能拿到 upload 进度）
 *   3. process  —— 字节发完了，等服务端转 AVIF / 落盘，进度条转不定态
 *
 * 格式统一由后端决定：前端只做「变小」，不改后缀，落盘格式由 `saveUpload` 决定。
 */
import { formatBytes, preprocessImage } from './image-preprocess';
import { createUploadPanel, type UploadProgressState } from './upload-progress';

const UPLOAD_URL = '/api/upload';

export interface UploadResult {
  ok: boolean;
  urls: string[];
  message?: string;
}

export interface UploadOptions {
  /** 是否显示进度面板（默认显示） */
  showProgress?: boolean;
}

interface PostResult {
  ok: boolean;
  url?: string;
  message?: string;
}

/** 上传接口的响应体（服务端见 src/pages/api/upload.ts） */
interface UploadPayload {
  ok?: boolean;
  url?: string;
  message?: string;
}

/**
 * 单文件上传，带上传阶段进度。
 *
 * 用 XMLHttpRequest 而不是 fetch：fetch 至今没有 request body 的上传进度事件，
 * 大图上传时完全没法告诉用户「已经传了多少」。
 */
function postFile(
  file: File,
  handlers: {
    /** 上传字节百分比 0~100 */
    onUploadProgress?: (percent: number) => void;
    /** 请求体已全部发出，开始等服务端响应 */
    onUploaded?: () => void;
  } = {},
): Promise<PostResult> {
  return new Promise<PostResult>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', UPLOAD_URL, true);
    xhr.responseType = 'text';
    xhr.setRequestHeader('Accept', 'application/json');
    // 同源 Cookie 由浏览器自动带上；显式声明以便与 fetch(credentials) 行为一致
    xhr.withCredentials = true;

    xhr.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      handlers.onUploadProgress?.(Math.round((event.loaded / event.total) * 100));
    });

    // 字节发完 ≠ 上传完成：服务端还要转 AVIF、写存储、登记媒体库
    xhr.upload.addEventListener('load', () => {
      handlers.onUploaded?.();
    });

    xhr.addEventListener('load', () => {
      let payload: UploadPayload | null = null;
      try {
        payload = JSON.parse(xhr.responseText) as UploadPayload;
      } catch {
        payload = null;
      }
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300 && Boolean(payload?.ok && payload.url),
        url: payload?.url,
        message: payload?.message,
      });
    });

    xhr.addEventListener('error', () => resolve({ ok: false }));
    xhr.addEventListener('timeout', () => resolve({ ok: false }));
    xhr.addEventListener('abort', () => resolve({ ok: false }));

    const formData = new FormData();
    formData.append('file', file, file.name);
    xhr.send(formData);
  });
}

/**
 * 逐个上传文件，返回成功的 URL 列表（失败的已抛出提示，不中断剩余文件）。
 *
 * 顺序上传而非并发：多张 20MB 图同时上传会把上行带宽切碎，
 * 单张的实际观感时间反而更长，进度也不好表达。
 */
export async function uploadFiles(
  files: FileList | File[],
  onError?: (message: string) => void,
  options: UploadOptions = {},
): Promise<UploadResult> {
  const list = Array.from(files);
  const urls: string[] = [];
  let lastMessage: string | undefined;

  const panel = options.showProgress === false ? null : createUploadPanel();

  try {
    for (let i = 0; i < list.length; i++) {
      const source = list[i];
      const base: Omit<UploadProgressState, 'stage'> = {
        index: i + 1,
        total: list.length,
        filename: source.name,
      };

      // ---- 阶段 1：本地压缩
      let file = source;
      let detail: string | undefined;
      panel?.update({ ...base, stage: 'compress' });
      try {
        const pre = await preprocessImage(source);
        file = pre.file;
        detail = pre.converted
          ? `${formatBytes(pre.originalSize)} → ${formatBytes(pre.size)}`
          : formatBytes(pre.size);
      } catch {
        /* 预压缩失败不挡上传 */
      }

      // ---- 阶段 2 / 3：上传 + 服务端处理
      panel?.update({ ...base, stage: 'upload', percent: 0, detail });

      const result = await postFile(file, {
        onUploadProgress: (percent) =>
          panel?.update({ ...base, stage: 'upload', percent, detail }),
        onUploaded: () => panel?.update({ ...base, stage: 'process', detail }),
      });

      if (result.ok && result.url) {
        urls.push(result.url);
      } else {
        lastMessage = result.message ?? '';
        if (lastMessage) onError?.(lastMessage);
        else onError?.('');
      }
    }
  } finally {
    panel?.close();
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