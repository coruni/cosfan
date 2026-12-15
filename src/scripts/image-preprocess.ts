/**
 * 客户端上传前压缩：在浏览器里先把图缩小一层，再交给上传接口。
 *
 * 背景：服务端 `saveUpload` 会统一转 AVIF，但那是在**文件传完之后**——
 * 用户传 15MB 的原图，还是要先等 15MB 走完网络才开始压。
 * 大图 + 弱网 = 上传转圈很久。
 *
 * 现在在上传前批量预压一遍：
 *   - 解码 → 缩放 → 编码全部放进 Web Worker（OffscreenCanvas），
 *     多张并发跑（按 CPU 核心数动态调整，4~8 个），主线程不卡、总耗时大幅缩短。
 *   - Worker / OffscreenCanvas 不可用时自动回退主线程逐张处理，功能不退化。
 *   - EXIF 方向由浏览器解码时自动摆正（createImageBitmap imageOrientation）。
 *   - 长边上限 1920（服务端是 2560，前端更激进以加快上传与编码）。
 *   - JPEG 保持 JPEG 重编码（q0.82）；PNG 改为 WebP（q0.82）——
 *     PNG 无损重编码慢且常压完更大，WebP 体积远小于 PNG 且保留透明通道。
 *     格式变化时同步改文件名后缀与 MIME，保证 Content-Type 与实际内容一致；
 *     最终落盘格式一律由后端 sharp 决定（转 AVIF）。
 *   - GIF / SVG / WebP / AVIF / HEIC / BMP 等跳过，原样上传交给后端处理。
 *   - 压完比原图还大、或浏览器不支持目标编码时放弃，用原文件传。
 *   注：APNG（多帧 PNG）会被压成静态 WebP；需要保留动画请用 GIF / 动态 WebP。
 *
 * 失败一律回退原文件：预压缩只是优化，绝不能挡住上传本身。
 */

/** 前端长边上限；服务端 content_upload_avif_max_edge 默认 2560 */
const MAX_EDGE = 1920;

/** 小于这个字节数不值得压（读文件 + 编码的开销超过收益） */
const MIN_BYTES = 96 * 1024;

/** 小于这个边长的图压不出收益，省掉一次解码 */
const MIN_EDGE = 320;

/**
 * 并发 worker 数：按 CPU 核心数动态决定，留 1 核给主线程与上传；
 * 下限 4 保证低核心机器也够快，上限 8 防止大图解码叠加把内存顶爆。
 */
function poolSize(): number {
  const cores =
    typeof navigator !== 'undefined' && Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency
      : 4;
  return Math.min(8, Math.max(4, cores - 1));
}

/** 输入 MIME → 前端编码目标：JPEG 保持原格式，PNG 转 WebP 大幅减小上传体积 */
interface EncodePlan {
  mime: string;
  quality: number;
}

const ENCODE_PLANS: Record<string, EncodePlan> = {
  'image/jpeg': { mime: 'image/jpeg', quality: 0.82 },
  'image/png': { mime: 'image/webp', quality: 0.82 },
};

/** 输出 MIME 对应的扩展名（仅在格式变化时用于改文件名） */
const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function planFor(file: File): EncodePlan | null {
  if (file.size < MIN_BYTES) return null;
  return ENCODE_PLANS[file.type] ?? null;
}

/** 格式变了才改后缀（png→webp）；同格式保留原文件名 */
function outputFile(file: File, blob: Blob, outputMime: string): File {
  const name =
    outputMime === file.type
      ? file.name
      : `${file.name.replace(/\.[^.]+$/, '')}.${MIME_EXT[outputMime] ?? 'bin'}`;
  return new File([blob], name, { type: outputMime, lastModified: file.lastModified });
}

export interface PreprocessResult {
  file: File;
  /** 压缩是否真的发生了（用于提示与统计） */
  converted: boolean;
  originalSize: number;
  /** 压缩后字节数（未压缩时等于 originalSize） */
  size: number;
}

interface WorkerRequest {
  id: number;
  file: File;
  maxEdge: number;
  outputMime: string;
  quality: number;
  minEdge: number;
  minBytes: number;
}

interface WorkerResponse {
  id: number;
  blob?: Blob;
  originalSize: number;
  size: number;
}

let nextRequestId = 1;

function keep(file: File): PreprocessResult {
  return { file, converted: false, originalSize: file.size, size: file.size };
}

function supportsWorkerPool(): boolean {
  return typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';
}

function createWorker(): Worker | null {
  try {
    // 不指定 type：Vite 按 classic worker(iife) 打包，与实际产物格式一致
    return new Worker(new URL('../workers/image-preprocess.worker.ts', import.meta.url));
  } catch {
    return null;
  }
}

/** 通过某个空闲 worker 压缩一张图；失败一律回退原文件 */
function compressViaWorker(worker: Worker, file: File): Promise<PreprocessResult> {
  const plan = planFor(file);
  if (!plan) return Promise.resolve(keep(file));

  return new Promise((resolve) => {
    const id = nextRequestId++;
    const cleanup = (): void => {
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onFailure);
    };
    const onMessage = (event: MessageEvent<WorkerResponse>): void => {
      if (event.data?.id !== id) return;
      cleanup();
      const { blob, originalSize, size } = event.data;
      if (!blob) {
        resolve({ file, converted: false, originalSize, size });
        return;
      }
      resolve({
        file: outputFile(file, blob, plan.mime),
        converted: true,
        originalSize,
        size,
      });
    };
    const onFailure = (): void => {
      cleanup();
      resolve(keep(file));
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onFailure);
    const request: WorkerRequest = {
      id,
      file,
      maxEdge: MAX_EDGE,
      outputMime: plan.mime,
      quality: plan.quality,
      minEdge: MIN_EDGE,
      minBytes: MIN_BYTES,
    };
    worker.postMessage(request);
  });
}

/** 主线程回退压缩（Worker / OffscreenCanvas 不可用时），逻辑与 worker 一致 */
async function compressInMainThread(file: File): Promise<PreprocessResult> {
  const plan = planFor(file);
  if (!plan) return keep(file);

  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    if (Math.max(bitmap.width, bitmap.height) < MIN_EDGE) return keep(file);

    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return keep(file);
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    bitmap = null;

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas!.toBlob((b) => resolve(b), plan.mime, plan.quality),
    );
    // toBlob 遇到不支持的类型也会回退到 PNG，必须核对实际类型再决定后缀
    if (!blob || blob.type !== plan.mime || blob.size >= file.size) return keep(file);

    return {
      file: outputFile(file, blob, plan.mime),
      converted: true,
      originalSize: file.size,
      size: blob.size,
    };
  } catch {
    return keep(file);
  } finally {
    bitmap?.close();
    canvas?.remove();
  }
}

/** 压缩单张（复用批量调度，统一 worker 生命周期） */
export async function preprocessImage(file: File): Promise<PreprocessResult> {
  const [result] = await preprocessImages([file]);
  return result;
}

/**
 * 批量并发预压缩。
 * onProgress 在每张处理完成时回调：index 为 0-based 位置，result 为该张结果。
 * worker 池用完即 terminate，不留全局常驻实例。
 */
export async function preprocessImages(
  files: FileList | File[],
  onProgress?: (source: File, index: number, total: number, result: PreprocessResult) => void,
): Promise<PreprocessResult[]> {
  const list = Array.from(files);
  const results: PreprocessResult[] = new Array(list.length);
  if (list.length === 0) return results;

  let workers: Worker[] = [];
  try {
    if (!supportsWorkerPool()) throw new Error('worker unsupported');
    const count = Math.min(poolSize(), list.length);
    workers = Array.from({ length: count }, () => createWorker()).filter(
      (w): w is Worker => w !== null,
    );
    if (workers.length === 0) throw new Error('no worker created');

    let cursor = 0;
    await Promise.all(
      workers.map(async (worker) => {
        while (cursor < list.length) {
          const index = cursor++;
          const source = list[index];
          const result = await compressViaWorker(worker, source);
          results[index] = result;
          onProgress?.(source, index, list.length, result);
        }
      }),
    );
  } catch {
    // worker 池整体不可用时降级主线程，保证功能不退化
    for (let i = 0; i < list.length; i++) {
      if (!results[i]) {
        results[i] = await compressInMainThread(list[i]);
        onProgress?.(list[i], i, list.length, results[i]);
      }
    }
  } finally {
    for (const worker of workers) worker.terminate();
  }

  return results;
}

/** 人类可读的字节数（提示用） */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
