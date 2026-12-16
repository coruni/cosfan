/**
 * 上传图片压缩：统一转成 AVIF。
 *
 * 背景：上传链路（`saveUpload`）原来是**原样落盘**——用户传 20MB 的 PNG
 * 就存一个 20MB 的 PNG，站点流量全烧在未压缩的原始图上。
 *
 * 现在上传后先过一道编码：
 *   - JPEG / PNG / TIFF / HEIC（sharp 能解且未压缩的）→ AVIF
 *   - AVIF / WebP → **原样保留**：已是压缩格式，二次编码收益为负
 *     （耗时翻倍、有画质损失；13 张 AVIF 串行重编码足以触发网关 100s 超时）
 *   - 动图（GIF / 动态 WebP）→ **原样保留**，转 AVIF 会丢动画帧
 *   - SVG → 原样保留（矢量，转位图反而是退化）
 *
 * 参数可在后台「系统设置 → 内容」调：
 *   content_upload_avif_enabled   —— 总开关（false 则原样落盘）
 *   content_upload_avif_quality   —— AVIF 质量（1~100，默认 62）
 *   content_upload_avif_max_edge  —— 长边上限（px，默认 2560，0 = 不缩放）
 *   content_upload_avif_effort    —— 编码耗时/压缩率权衡（0~9，默认 4）
 */
import { getPublicConfig } from '../api/endpoints';

export interface UploadOptimizeResult {
  buffer: Buffer;
  /** 落盘用的扩展名（不含点） */
  ext: string;
  mime: string;
  /** 是否真的做了转换 */
  converted: boolean;
  /** 原图字节数 */
  originalSize: number;
  /** 转换后字节数（未转换时等于 originalSize） */
  size: number;
  width?: number;
  height?: number;
  /** 未转换时的原因（用于日志与排查） */
  skipped?: string;
}

interface UploadOptimizeOptions {
  enabled: boolean;
  quality: number;
  maxEdge: number;
  effort: number;
}

const DEFAULTS: UploadOptimizeOptions = {
  enabled: true,
  quality: 62,
  maxEdge: 2560,
  effort: 4,
};

/**
 * 不重编码的输入类型：
 *   - 矢量（SVG）、动图（GIF / 动态 WebP）—— 转 AVIF 会丢帧或退化
 *   - 已压缩格式（AVIF / WebP）—— 二次编码只会更慢、更大、掉画质
 *
 * AVIF/WebP 同时按 MIME 与扩展名判断：浏览器给的 file.type 有时为空或
 * application/octet-stream，单靠 MIME 会漏判。
 */
const PASSTHROUGH_MIME = new Set([
  'image/svg+xml',
  'image/gif',
  'image/avif',
  'image/webp',
]);
const PASSTHROUGH_EXT = new Set(['svg', 'gif', 'avif', 'webp']);

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

async function loadOptions(): Promise<UploadOptimizeOptions> {
  try {
    const cfg = (await getPublicConfig()) as Record<string, unknown>;
    const enabled =
      cfg.content_upload_avif_enabled === undefined
        ? DEFAULTS.enabled
        : cfg.content_upload_avif_enabled === true || cfg.content_upload_avif_enabled === 'true';

    const quality = Number(cfg.content_upload_avif_quality);
    const maxEdge = Number(cfg.content_upload_avif_max_edge);
    const effort = Number(cfg.content_upload_avif_effort);

    return {
      enabled,
      quality: Number.isFinite(quality) ? clamp(Math.round(quality), 1, 100) : DEFAULTS.quality,
      maxEdge: Number.isFinite(maxEdge) ? clamp(Math.round(maxEdge), 0, 8192) : DEFAULTS.maxEdge,
      effort: Number.isFinite(effort) ? clamp(Math.round(effort), 0, 9) : DEFAULTS.effort,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

/** 判断是不是多帧（动图）：转换会丢帧，必须原样保留 */
async function isAnimated(sharp: typeof import('sharp').default, input: Buffer): Promise<boolean> {
  try {
    const meta = await sharp(input).metadata();
    // pages > 1 表示多帧；部分动图 sharp 只报 pages
    return (meta.pages ?? 1) > 1;
  } catch {
    return false;
  }
}

/**
 * 把上传的图片压缩成 AVIF。
 *
 * 任何一步失败都不应阻断上传：出错时返回原 buffer（converted=false），
 * 由调用方继续按原样落盘——上传成功优先于压缩成功。
 */
export async function optimizeUploadImage(
  input: Buffer,
  ext: string,
  mime: string,
): Promise<UploadOptimizeResult> {
  const originalSize = input.length;
  const passthrough = (skipped: string): UploadOptimizeResult => ({
    buffer: input,
    ext,
    mime,
    converted: false,
    originalSize,
    size: originalSize,
    skipped,
  });

  const opts = await loadOptions();
  if (!opts.enabled) return passthrough('已关闭');
  if (PASSTHROUGH_MIME.has(mime) || PASSTHROUGH_EXT.has(ext)) {
    return passthrough('矢量图/动图/已压缩格式不转换');
  }
  if (input.length === 0) return passthrough('空文件');

  let sharp: typeof import('sharp').default;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    return passthrough('sharp 不可用');
  }

  try {
    if (await isAnimated(sharp, input)) return passthrough('动图不转换');

    let pipeline = sharp(input).rotate(); // 按 EXIF 摆正，并顺带丢掉元数据
    if (opts.maxEdge > 0) {
      // withoutEnlargement：小图不放大，避免"压缩后反而更大"
      pipeline = pipeline.resize({
        width: opts.maxEdge,
        height: opts.maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }

    const out = await pipeline
      .avif({ quality: opts.quality, effort: opts.effort })
      .toBuffer({ resolveWithObject: true });

    // 极小图 / 已高度优化时 AVIF 可能反而更大，这种情况保留原图
    if (out.data.length >= originalSize) {
      return passthrough(`压缩后更大（${out.data.length} ≥ ${originalSize}）`);
    }

    return {
      buffer: out.data,
      ext: 'avif',
      mime: 'image/avif',
      converted: true,
      originalSize,
      size: out.data.length,
      width: out.info.width,
      height: out.info.height,
    };
  } catch (error) {
    return passthrough(error instanceof Error ? `转换失败：${error.message}` : '转换失败');
  }
}
