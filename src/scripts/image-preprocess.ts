/**
 * 客户端上传前压缩：在浏览器里先把图缩小一层，再交给上传接口。
 *
 * 背景：服务端 `saveUpload` 会统一转 AVIF，但那是在**文件传完之后**——
 * 用户传 15MB 的原图，还是要先等 15MB 走完网络才开始压。
 * 大图 + 弱网 = 上传转圈很久。
 *
 * 现在在上传前用 Canvas 预压一遍：
 *   - EXIF 方向已由浏览器解码时自动摆正（createImageBitmap 处理 imageOrientation）
 *   - 长边超过上限等比缩小（默认 2560，与服务端 max_edge 一致）
 *   - **保持原格式**：JPEG 仍编码成 JPEG（q0.82），PNG 仍编码成 PNG。
 *     不在这里转 WebP/AVIF —— 格式（后缀）统一由后端决定（最终落盘 AVIF），
 *     前端只负责「变小」，避免上传出去的 Content-Type / 后缀与实际不符。
 *   - GIF / SVG / WebP / AVIF / HEIC / BMP 等一律跳过，原样上交给后端处理
 *   - 压完比原图还大就放弃，用原文件传
 *
 * 失败一律回退原文件：预压缩只是优化，绝不能挡住上传本身。
 */

/** 与服务端 content_upload_avif_max_edge 默认值一致 */
const MAX_EDGE = 2560;

/** JPEG 重编码质量：视觉上接近服务端 AVIF q62，但体积仍有明显收益 */
const JPEG_QUALITY = 0.82;

/** 小于这个字节数不值得压（读文件 + 编码的开销超过收益） */
const MIN_BYTES = 96 * 1024;

export interface PreprocessResult {
  file: File;
  /** 压缩是否真的发生了（用于提示与统计） */
  converted: boolean;
  originalSize: number;
  /** 压缩后字节数（未压缩时等于 originalSize） */
  size: number;
}

/**
 * 能在 Canvas 里用「同一格式」重新编码的类型。
 * 其余类型（webp/avif/heic/bmp/tiff…）前端没有对应编码器，
 * 强行编码必然改后缀 —— 直接跳过，交给后端的 sharp 处理。
 */
const SAME_FORMAT_ENCODABLE = new Set(['image/jpeg', 'image/png']);

/** 小于这个边长的图压不出收益，省掉一次解码 */
const MIN_EDGE = 320;

/**
 * 上传前压缩单个图片文件。
 * 任何异常都回退为原文件——上传成功优先于压缩成功。
 */
export async function preprocessImage(file: File): Promise<PreprocessResult> {
  const keep = (): PreprocessResult => ({
    file,
    converted: false,
    originalSize: file.size,
    size: file.size,
  });

  if (file.size < MIN_BYTES) return keep();
  if (!file.type.startsWith('image/')) return keep();
  // 只处理「能用同格式重编码」的位图；其余保持原样交给服务端
  if (!SAME_FORMAT_ENCODABLE.has(file.type)) return keep();

  let bitmap: ImageBitmap | null = null;
  let canvas: HTMLCanvasElement | null = null;

  try {
    // createImageBitmap 会按 EXIF 摆正方向（Chrome / Firefox / Safari 均已支持）
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });

    // 常规手机/相机图都远大于这个边长；太小的图重编码没意义
    if (Math.max(bitmap.width, bitmap.height) < MIN_EDGE) return keep();

    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return keep();
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    bitmap = null;

    const mime = file.type;
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas!.toBlob(
        (b) => resolve(b),
        mime,
        // PNG 是无损编码，第三参数会被忽略；只有 JPEG 用质量
        mime === 'image/jpeg' ? JPEG_QUALITY : undefined,
      ),
    );
    if (!blob || blob.size >= file.size) {
      // 压完更大（小图 / 已高度优化图）就不换了
      return keep();
    }

    // 关键：沿用原文件名与扩展名，不改后缀
    const converted = new File([blob], file.name, {
      type: mime,
      lastModified: file.lastModified,
    });
    return { file: converted, converted: true, originalSize: file.size, size: converted.size };
  } catch {
    return keep();
  } finally {
    bitmap?.close();
    canvas?.remove();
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