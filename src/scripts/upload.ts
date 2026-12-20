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
  /** 由调用方提供排序时，上传及返回结果按当前文件顺序。 */
  preserveOrder?: boolean;
  /** 每个文件进入新阶段 / 上传百分比变化时回调 */
  onProgress?: UploadProgressHandler;
}

interface PostResult {
  ok: boolean;
  /** 每个文件对应的 url，与输入同序；失败项为 null */
  results: Array<string | null>;
  urls: string[];
  message?: string;
}

/** 上传接口的响应体（服务端见 src/pages/api/upload.ts） */
interface UploadPayload {
  ok?: boolean;
  /** 兼容单文件调用方 */
  url?: string;
  urls?: string[];
  results?: Array<string | null>;
  message?: string;
}

/**
 * 一次性上传全部文件：一个 FormData 装下所有 file，只发一个 POST。
 *
 * 用 XMLHttpRequest 而不是 fetch：fetch 至今没有 request body 的上传进度事件，
 * 大图上传时完全没法告诉用户「已经传了多少」。
 */
function postFiles(
  files: File[],
  handlers: {
    /** 整体上传字节百分比 0~100 */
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

    // 字节发完 ≠ 上传完成：服务端还要逐个转 AVIF、写存储、登记媒体库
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
      const httpOk = xhr.status >= 200 && xhr.status < 300;
      const urls = payload?.urls ?? (payload?.url ? [payload.url] : []);
      // 老后端没有 results 时退化为按顺序取 urls（能覆盖全成功场景）
      const results =
        payload?.results ?? files.map((_, i) => urls[i] ?? null);
      resolve({
        ok: httpOk && Boolean(payload?.ok) && urls.length > 0,
        results,
        urls,
        message: payload?.message,
      });
    });

    const fail = (): PostResult => ({ ok: false, results: [], urls: [] });
    xhr.addEventListener('error', () => resolve(fail()));
    xhr.addEventListener('timeout', () => resolve(fail()));
    xhr.addEventListener('abort', () => resolve(fail()));

    const formData = new FormData();
    for (const file of files) formData.append('file', file, file.name);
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
 * 上传文件，返回成功的 URL 列表（失败的已抛出提示，不中断其余文件）。
 *
 * 原图直接上传，不做浏览器端预压缩；压缩 / 转 AVIF 全部由后端处理。
 * 所有文件装进同一个请求一次性上传（见 postFiles）；XHR 只能给出整体字节
 * 进度，因此把同一个百分比广播给每张占位卡，它们同步推进。
 * 成功的 URL 与提交顺序一致，默认按文件名自然排序。
 */
export async function uploadFiles(
  files: FileList | File[],
  onError?: (message: string) => void,
  options: UploadOptions = {},
): Promise<UploadResult> {
  const input = Array.from(files);
  const list = options.preserveOrder ? input : sortFilesByName(input);
  if (list.length === 0) return { ok: false, urls: [] };

  // 一次性上传：整体进度同步喂给每一张卡的回调
  const reportAll = (state: UploadState): void => {
    for (let i = 0; i < list.length; i++) {
      options.onProgress?.(list[i], i, list.length, state);
    }
  };

  reportAll({ stage: 'upload', percent: 0 });
  const posted = await postFiles(list, {
    onUploadProgress: (percent) => reportAll({ stage: 'upload', percent }),
    onUploaded: () => reportAll({ stage: 'process' }),
  });

  const urls: string[] = [];
  let lastMessage: string | undefined;
  for (let i = 0; i < list.length; i++) {
    const url = posted.results[i];
    if (url) {
      urls.push(url);
    } else {
      lastMessage = posted.message ?? '';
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
