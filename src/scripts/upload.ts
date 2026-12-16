/**
 * 图片上传（后台/前台共用）。
 *
 * 由 `admin-form.ts`（通用 CRUD 弹窗的 [data-upload-for]）、
 * `article-form.ts`（文章表单的图集 / 封面）与个人资料页共用，
 * 避免多份 fetch 逻辑漂移。
 *
 * 两段耗时，逐文件回调进度（由调用方画在自己的列表项 / 按钮上）：
 *   1. upload  —— 原图走网络，有真实百分比（XMLHttpRequest 才能拿到 upload 进度）
 *   2. process —— 字节发完了，等服务端转 AVIF / 落盘，进度转不定态
 *
 * 前端不再预压缩：原图直接上传，压缩与格式转换统一交给后端 sharp
 * （见 src/lib/media/optimize.ts）。这样 AVIF / WebP 等已压缩格式不会被二次编码，
 * 也避免浏览器端重编码带来的画质损失与重复劳动。
 */
import type { UploadState } from './upload-progress';

const UPLOAD_URL = '/api/upload';

export interface UploadResult {
  ok: boolean;
  urls: string[];
  message?: string;
}

/** 单个文件的上传进度回调：state 由 upload-progress 的展示组件渲染 */
export type UploadProgressHandler = (
  file: File,
  index: number,
  total: number,
  state: UploadState,
) => void;

export interface UploadOptions {
  /** 每个文件进入新阶段 / 上传百分比变化时回调 */
  onProgress?: UploadProgressHandler;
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
 * 文件名自然排序比较器：数字段按数值比较，img2.png 排在 img10.png 前；
 * 大小写 / 重音不敏感，避免仅因大小写造成跳序。
 */
const nameCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** 按文件名自然排序，返回新数组（不改原数组）。图集上传靠它保持 1…10 的直觉顺序。 */
export function sortFilesByName<T extends File>(files: T[]): T[] {
  return [...files].sort((a, b) => nameCollator.compare(a.name, b.name));
}

/**
 * 上传文件，返回成功的 URL 列表（失败的已抛出提示，不中断剩余文件）。
 *
 * 原图直接上传，不做浏览器端预压缩；压缩 / 转 AVIF 全部由后端处理。
 * 上传串行 —— 多张 20MB 图同时上传会把上行带宽切碎，单张观感时间反而更长，
 * 进度也不好表达。上传前按文件名自然排序，避免 img10 排在 img2 前的错乱。
 */
export async function uploadFiles(
  files: FileList | File[],
  onError?: (message: string) => void,
  options: UploadOptions = {},
): Promise<UploadResult> {
  const list = sortFilesByName(Array.from(files));
  const urls: string[] = [];
  let lastMessage: string | undefined;

  // 逐张串行上传：原文件不经任何前端编码，直接交给 /api/upload
  for (let i = 0; i < list.length; i++) {
    const source = list[i];
    const report = (state: UploadState): void =>
      options.onProgress?.(source, i, list.length, state);

    report({ stage: 'upload', percent: 0 });

    const result = await postFile(source, {
      onUploadProgress: (percent) => report({ stage: 'upload', percent }),
      onUploaded: () => report({ stage: 'process' }),
    });

    if (result.ok && result.url) {
      urls.push(result.url);
    } else {
      lastMessage = result.message ?? '';
      onError?.(lastMessage);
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