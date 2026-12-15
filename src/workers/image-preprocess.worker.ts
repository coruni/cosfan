/**
 * 图片预压缩 Worker —— 后台线程完成解码 → 等比缩放 → 按目标格式编码。
 *
 * 主线程只负责调度和上传，大图的 createImageBitmap / drawImage / convertToBlob
 * 都留在 worker 里，页面不会再因为压缩而卡住。
 * JPEG 保持 JPEG 重编码，PNG 转 WebP（体积远小于 PNG，后端仍统一转 AVIF）。
 */

interface CompressRequest {
  id: number;
  file: File;
  maxEdge: number;
  /** 目标 MIME，由主线程按输入类型决定 */
  outputMime: string;
  quality: number;
  minEdge: number;
  minBytes: number;
}

interface CompressResponse {
  id: number;
  /** 压缩成功且确实变小时才有值；Blob 可被结构化克隆传回主线程 */
  blob?: Blob;
  originalSize: number;
  size: number;
}

// 项目 tsconfig 只带 DOM lib，这里用最小接口断言，避免引入 WebWorker lib 造成全局类型冲突
interface WorkerScope {
  postMessage(message: CompressResponse): void;
  onmessage: ((event: MessageEvent<CompressRequest>) => void) | null;
}

const scope = self as unknown as WorkerScope;

scope.onmessage = async (event: MessageEvent<CompressRequest>): Promise<void> => {
  const { id, file, maxEdge, outputMime, quality, minEdge, minBytes } = event.data;
  const reply = (result: Omit<CompressResponse, 'id'>): void =>
    scope.postMessage({ id, ...result });

  if (file.size < minBytes) {
    reply({ originalSize: file.size, size: file.size });
    return;
  }

  let bitmap: ImageBitmap | null = null;
  try {
    // 按 EXIF 摆正方向；解码是大头，放在 worker 里不挡 UI
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });

    if (Math.max(bitmap.width, bitmap.height) < minEdge) {
      reply({ originalSize: file.size, size: file.size });
      return;
    }

    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reply({ originalSize: file.size, size: file.size });
      return;
    }

    ctx.drawImage(bitmap, 0, 0, w, h);
    // 画完立刻释放原图 bitmap，避免多张并发时内存叠加
    bitmap.close();
    bitmap = null;

    const blob = await canvas.convertToBlob({ type: outputMime, quality });
    // 浏览器不支持目标编码时会静默回退到 PNG：此时 Content-Type 与内容不符，
    // 直接放弃压缩、交回原文件，避免后端按错误后缀处理。
    if (blob.type !== outputMime || blob.size >= file.size) {
      reply({ originalSize: file.size, size: file.size });
      return;
    }

    reply({ blob, originalSize: file.size, size: blob.size });
  } catch {
    // 任何异常都回退原文件，绝不让压缩挡住上传
    reply({ originalSize: file.size, size: file.size });
  } finally {
    bitmap?.close();
  }
};
