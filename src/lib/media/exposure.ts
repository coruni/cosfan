/**
 * 暴露等级（图片状态分级）定义与映射。
 *
 * 四级暴露程度，由弱到强：
 *   SAFE（安全） < SUGGESTIVE（擦边） < PARTIAL（部分暴露） < EXPLICIT（明确裸露）
 * 另加 UNREVIEWED（未审）作为初始态。
 *
 * 与 openmoderate 的违规类别做映射：审核返回的 violations 里带 name/parent，
 * 这里按关键字归类到暴露等级，并把置信度作为 exposureScore 快照。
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
const LABEL_RULES: Array<{ level: ExposureLevel; words: string[] }> = [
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

function normalize(v: ModerationViolation): string {
  return `${v.name ?? ''} ${v.parent ?? ''}`.toLowerCase().replace(/\s+/g, ' ');
}

/** 判断一条违规属于哪个暴露等级（无匹配返回 null） */
function levelOfViolation(v: ModerationViolation): ExposureLevel | null {
  const text = normalize(v);
  for (const rule of LABEL_RULES) {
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
 * - 取命中的最高等级
 * - score 取该等级内最高置信度
 * - 无任何暴露类违规 → SAFE
 */
export function classifyExposure(violations: ModerationViolation[]): ExposureClassification {
  let best: ExposureLevel = 'SAFE';
  let bestScore = 0;
  const matched: string[] = [];

  for (const v of violations) {
    const level = levelOfViolation(v);
    if (!level) continue;
    matched.push(v.name);
    if (EXPOSURE_RANK[level] > EXPOSURE_RANK[best]) {
      best = level;
      bestScore = Number(v.confidence ?? 0);
    } else if (level === best) {
      bestScore = Math.max(bestScore, Number(v.confidence ?? 0));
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
