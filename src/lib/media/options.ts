/**
 * 审核精度与烘焙模糊强度的站点级配置。
 *
 * 这些参数以前是写死在源码里的常量，改一次要改代码重新发版；
 * 现在挪到 configs 表，后台「系统设置 → 内容」改完立即生效。
 *
 *   content_moderation_min_confidence —— 识别置信度门槛（0~1，默认 0.3）
 *   content_moderation_labels        —— nsfwpy 类别 → 暴露等级映射表（JSON，可覆盖默认表）
 *   content_moderation_nsfw_labels   —— 胜出后额外标记文章 NSFW 的 nsfwpy 类别（逗号分隔）
 *   content_blur_sigma               —— 高斯模糊半径（px，默认 40）
 *   content_blur_pixelate            —— 像素化强度（缩到 1/N 再放大，0 = 关闭，默认 24）
 *   content_blur_quality             —— 烘焙图 webp 质量（默认 50）
 */
import { getPublicConfig } from '../api/endpoints';
import {
  DEFAULT_LABEL_RULES,
  DEFAULT_MIN_CONFIDENCE,
  parseLabelRules,
  type ModerationOptions,
} from './exposure';

export interface BlurParams {
  /** 高斯模糊半径（px） */
  sigma: number;
  /** 像素化强度：先缩到 1/N 再放大，0 = 关闭 */
  pixelate: number;
  /** 烘焙图 webp 质量 */
  quality: number;
}

export const DEFAULT_BLUR_PARAMS: BlurParams = {
  sigma: 40,
  pixelate: 24,
  quality: 50,
};

/** 把配置里的字符串安全转成数字；非法 / 缺省回退 fallback */
function num(value: unknown, fallback: number, min: number, max: number): number {
  if (value == null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function readContentConfig(): Promise<Record<string, unknown>> {
  try {
    const cfg = await getPublicConfig();
    return (cfg ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** 读取审核判定参数（置信度门槛 + nsfwpy 类别等级映射表） */
export async function loadModerationOptions(): Promise<ModerationOptions> {
  const cfg = await readContentConfig();
  const minConfidence = num(cfg.content_moderation_min_confidence, DEFAULT_MIN_CONFIDENCE, 0, 1);
  const rules =
    parseLabelRules(
      typeof cfg.content_moderation_labels === 'string' ? cfg.content_moderation_labels : null,
    ) ?? DEFAULT_LABEL_RULES;
  return {
    minConfidence,
    rules,
    suggestiveConfidence: num(
      cfg.content_moderation_suggestive_confidence,
      Math.min(minConfidence, 0.3),
      0,
      1,
    ),
    partialConfidence: num(cfg.content_moderation_partial_confidence, minConfidence, 0, 1),
    explicitConfidence: num(cfg.content_moderation_explicit_confidence, minConfidence, 0, 1),
    detectorConfidence: num(cfg.content_moderation_detector_confidence, 0.9, 0, 1),
  };
}

/**
 * 读取「命中即标记文章 NSFW」的类别列表。
 * 站点配置优先于环境变量 NSFWPY_NSFW_LABELS。
 */
export async function loadNsfwLabels(fallback: string[]): Promise<string[]> {
  const cfg = await readContentConfig();
  const raw = cfg.content_moderation_nsfw_labels;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const list = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length > 0) return list;
  }
  return fallback;
}

/** 读取烘焙模糊参数 */
export async function loadBlurParams(): Promise<BlurParams> {
  const cfg = await readContentConfig();
  return {
    sigma: num(cfg.content_blur_sigma, DEFAULT_BLUR_PARAMS.sigma, 0, 200),
    pixelate: Math.round(num(cfg.content_blur_pixelate, DEFAULT_BLUR_PARAMS.pixelate, 0, 64)),
    quality: Math.round(num(cfg.content_blur_quality, DEFAULT_BLUR_PARAMS.quality, 1, 100)),
  };
}
