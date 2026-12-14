/**
 * 暴露等级（图片状态分级）定义与映射。
 *
 * 四级暴露程度，由弱到强：
 *   SAFE（安全） < SUGGESTIVE（擦边） < PARTIAL（部分暴露） < EXPLICIT（明确裸露）
 * 另加 UNREVIEWED（未审）作为初始态。
 *
 * 与 openmoderate 的违规类别做映射：审核返回的 violations 里带 name/parent，
 * 这里按关键字归类到暴露等级，并把置信度作为 exposureScore 快照。
 *
 * 「识别精度」怎么调（后台 系统设置 → 内容）：
 *   content_moderation_min_confidence —— 置信度门槛（0~1，默认 0.3）。
 *     调低 → 更敏感，更多图被判为敏感并生成模糊图（漏放少、误报多）；
 *     调高 → 更保守，少误报，但弱命中的敏感图可能按 SAFE 处理、直接露原图。
 *   content_moderation_labels —— 暴露等级关键字表（JSON），可覆盖下面的默认表。
 *   content_moderation_nsfw_labels —— 命中即把文章标记为 NSFW 的类别（逗号分隔）。
 */
import type { ModerationViolation } from '../moderation/client';

export const EXPOSURE_LEVELS = ['UNREVIEWED', 'SAFE', 'SUGGESTIVE', 'PARTIAL', 'EXPLICIT'] as const;
export type ExposureLevel = (typeof EXPOSURE_LEVELS)[number];

/** 等级顺序权重（用于排序 / 比较「是否达到某档」） */
export const EXPOSURE_RANK: Record<ExposureLevel, number> = {
  UNREVIEWED: -1,
  SAFE: 0,
  SUGGESTIVE: 1,
  PARTIAL: 2,
  EXPLICIT: 3,
};

/**
 * 关键字 → 暴露等级。
 * 注意匹配顺序：从强到弱遍历，命中即定档（避免 "partial_nudity" 被 "nudity" 提前吃掉后误判为 EXPLICIT）。
 * 因此显式先放 PARTIAL 的细分词，再放 EXPLICIT。
 */
export interface LabelRule {
  level: ExposureLevel;
  words: string[];
}

export const DEFAULT_LABEL_RULES: LabelRule[] = [
  // 部分暴露（明确但非全裸）
  {
    level: 'PARTIAL',
    words: ['partial_nudity', 'partial-nudity', 'topless', 'semi_nude', 'semi-nude', 'underwear', 'lingerie', 'cleavage', 'exposed'],
  },
  // 擦边（着装但挑逗）
  {
    level: 'SUGGESTIVE',
    words: ['suggestive', 'swimwear', 'bikini', 'revealing', 'sexy', 'provocative'],
  },
  // 明确裸露
  {
    level: 'EXPLICIT',
    words: ['explicit', 'nudity', 'nude', 'porn', 'sexual', 'genital', 'nsfw', 'sex', 'erotic', 'adult'],
  },
];

/** 默认置信度门槛：低于此值的违规视为噪声 */
export const DEFAULT_MIN_CONFIDENCE = 0.3;

/** 判定用的可调参数 */
export interface ModerationOptions {
  /** 置信度门槛（0~1） */
  minConfidence: number;
  /** 关键字 → 等级规则 */
  rules: LabelRule[];
}

export const DEFAULT_MODERATION_OPTIONS: ModerationOptions = {
  minConfidence: DEFAULT_MIN_CONFIDENCE,
  rules: DEFAULT_LABEL_RULES,
};

function normalize(v: ModerationViolation): string {
  return `${v.name ?? ''} ${v.parent ?? ''}`.toLowerCase().replace(/\s+/g, ' ');
}

/**
 * 解析后台配置的暴露等级关键字表。
 *
 * 配置值是 JSON，形如：
 *   {"PARTIAL":["topless","lingerie"],"SUGGESTIVE":["bikini"],"EXPLICIT":["nudity","porn"]}
 * 解析失败 / 等级非法时返回 null（调用方回退默认表），不做静默改写。
 */
export function parseLabelRules(raw: string | null | undefined): LabelRule[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const rules: LabelRule[] = [];
  for (const [level, words] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(EXPOSURE_LEVELS as readonly string[]).includes(level)) continue;
    if (level === 'UNREVIEWED') continue;
    if (!Array.isArray(words)) continue;
    const list = words.map((w) => String(w).trim().toLowerCase()).filter(Boolean);
    if (list.length === 0) continue;
    rules.push({ level: level as ExposureLevel, words: list });
  }
  return rules.length > 0 ? rules : null;
}

/**
 * 判断一条违规属于哪个暴露等级（无匹配返回 null）。
 * 规则按调用方给定的顺序遍历，命中即定档。
 */
function levelOfViolation(v: ModerationViolation, rules: LabelRule[]): ExposureLevel | null {
  const text = normalize(v);
  for (const rule of rules) {
    if (rule.words.some((w) => text.includes(w))) return rule.level;
  }
  return null;
}

export interface ExposureClassification {
  exposure: ExposureLevel;
  score: number;
  /** 命中的类别名（用于展示/排障） */
  matched: string[];
}

/**
 * 依据审核违规列表归类暴露等级。
 * - 置信度低于门槛的违规直接忽略（噪声）
 * - 取命中的最高等级
 * - score 取该等级内最高置信度
 * - 无任何暴露类违规 → SAFE
 */
export function classifyExposure(
  violations: ModerationViolation[],
  options?: Partial<ModerationOptions>,
): ExposureClassification {
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const rules = options?.rules ?? DEFAULT_LABEL_RULES;

  let best: ExposureLevel = 'SAFE';
  let bestScore = 0;
  const matched: string[] = [];

  for (const v of violations) {
    const confidence = Number(v.confidence ?? 0);
    // 置信度门槛：站点设置的下限与审核服务自带阈值取更严的那个
    const gate = Math.max(minConfidence, Number(v.threshold ?? 0) || 0);
    if (confidence < gate) continue;

    const level = levelOfViolation(v, rules);
    if (!level) continue;
    matched.push(v.name);
    if (EXPOSURE_RANK[level] > EXPOSURE_RANK[best]) {
      best = level;
      bestScore = confidence;
    } else if (level === best) {
      bestScore = Math.max(bestScore, confidence);
    }
  }

  return { exposure: best, score: bestScore, matched };
}

/**
 * 该暴露等级是否应把文章标记为 NSFW（明确裸露才算「明确 nsfw」）。
 * PARTIAL/SUGGESTIVE 只在媒体分级里体现，不强推文章进 NSFW 区。
 */
export function isNsfwLevel(level: ExposureLevel): boolean {
  return level === 'EXPLICIT';
}

/** 人类可读标签（后台展示用） */
export function exposureLabel(level: string, locale: 'zh' | 'en' = 'zh'): string {
  const zh: Record<string, string> = {
    UNREVIEWED: '未审',
    SAFE: '安全',
    SUGGESTIVE: '擦边',
    PARTIAL: '部分暴露',
    EXPLICIT: '明确裸露',
  };
  const en: Record<string, string> = {
    UNREVIEWED: 'Unreviewed',
    SAFE: 'Safe',
    SUGGESTIVE: 'Suggestive',
    PARTIAL: 'Partial',
    EXPLICIT: 'Explicit',
  };
  return (locale === 'en' ? en : zh)[level] ?? level;
}
