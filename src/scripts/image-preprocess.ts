/**
 * 客户端上传前压缩：在浏览器里先把图转成 WebP，再交给上传接口。
 *
 * 背景：服务端 `saveUpload` 会统一转 AVIF，但那是在**文件传完之后**——
 * 用户传 15MB 的原图，还是要先等 15MB 走完网络才开始压。
 * 大图 + 弱网 = 上传转圈很久。
 *
 * 现在在上传前先用 Canvas 预压一遍：
 *   - EXIF 方向已由浏览器解码时自动摆正（createImageBitmap 处理 imageOrientation）
 *   - 长边超过上限等比缩小（默认 2560，与服务端 max_edge 一致）
 *   - 转 WebP（浏览器无 AVIF 编码器，WebP 是 canvas.toBlob 支持的最优格式；
 *     服务端拿到后若仍是位图还会再转 AVIF，二次编码收益递减但体积只会更小）
 *   - GIF / SVG 等跳过（服务端有同样的 passthrough 逻辑）
 *   - 压完比原图还大就放弃，用原文件传
 *
 * 失败一律回退原文件：预压缩只是优化，绝不能挡住上传本身。
 */

/** 与服务端 content_upload_avif_max_edge 默认值一致 */
const MAX_EDGE = 2560;

/** WebP 质量：视觉上与 AVIF q62 接近 */
const QUALITY = 0.72;

/** 小于这个字节数不值得压（读文件 + 编码的开销超过收益） */
const MIN_BYTES = 96 * 1024;

export interface PreprocessResult {
  file: File;
  /** 压缩是否真的发生了（用于提示与统计） */
  converted: boolean;
  originalSize: number;
}

/** 需要原样跳过的类型（矢量 / 动图），与服务端 PASSTHROUGH_MIME 对齐 */
const PASSTHROUGH = new Set(['image/svg+xml', 'image/gif']);

/**
 * 上传前压缩单个图片文件。
 * 任何异常都回退为原文件——上传成功优先于压缩成功。
 */
export async function preprocessImage(file: File): Promise<PreprocessResult> {
  if (file.size < MIN_BYTES) return { file, converted: false, originalSize: file.size };
  if (PASSTHROUGH.has(file.type)) return { file, converted: false, originalSize: file.size };
  // 非位图（如未知的二进制）不碰
  if (!file.type.startsWith('image/')) return { file, converted: false, originalSize: file.size };
  // 已经是 webp/avif/jxl 的高压缩格式不再压一遍（收益小）
  if (/image\/(webp|avif|heic|heif)/.test(file.type)) {
    return { file, converted: false, originalSize: file.size };
  }

  try {
    // createImageBitmap 会按 EXIF 摆正方向（Chrome / Firefox / Safari 均已支持）
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });

    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return { file, converted: false, originalSize: file.size };
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/webp', QUALITY),
    );
    canvas.remove();
    if (!blob || blob.size >= file.size) {
      // 压完更大（小图 / 已优化图）就不换了
      return { file, converted: false, originalSize: file.size };
    }

    const baseName = (file.name.replace(/\.[^.]+$/, '') || 'image').slice(0, 80);
    const converted = new File([blob], `${baseName}.webp`, { type: 'image/webp' });
    return { file: converted, converted: true, originalSize: file.size };
  } catch {
    return { file, converted: false, originalSize: file.size };
  }
}

/** 批量预处理（按顺序逐个跑，避免大图同时解码把内存顶爆） */
export async function preprocessImages(
  files: FileList | File[],
  onProgress?: (done: number, total: number) => void,
): Promise<PreprocessResult[]> {
  const list = Array.from(files);
  const out: PreprocessResult[] = [];
  for (let i = 0; i < list.length; i++) {
    out.push(await preprocessImage(list[i]));
    onProgress?.(i + 1, list.length);
  }
  return out;
}

/** 人类可读的字节数（提示用） */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
