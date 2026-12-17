/**
 * 暴露等级（图片状态分级）与 nsfwpy 识别结果的映射。
 *
 * 四级暴露程度，由弱到强：
 *   SAFE（安全） < SUGGESTIVE（擦边） < PARTIAL（部分暴露） < EXPLICIT（明确裸露）
 * 另加 UNREVIEWED（未审）作为初始态。
 *
 * ── 与 nsfwpy 的对应关系（这是判定边界的唯一依据）──────────────────────
 * nsfwpy 的 POST /classify 返回五类概率（和约等于 1）：
 *   porn     → EXPLICIT（明确裸露，算 NSFW）
 *   hentai   → EXPLICIT（动漫色情，算 NSFW）
 *   sexy     → SUGGESTIVE（擦边/性感，不算 NSFW）
 *   drawing  → 安全（不参与分级）
 *   neutral  → 安全（不参与分级）
 *
 * NSFW 门槛 = PARTIAL 及以上（即 EXPLICIT / PARTIAL 命中）；SUGGESTIVE 擦边不算。
 * 由于 nsfwpy 不自带每类阈值，置信度门槛由站点配置 content_moderation_min_confidence
 * （0~1，默认 0.3）决定：低于门槛的概率视为噪声忽略。
 *
 * 「识别精度」怎么调（后台 系统设置 → 内容）：
 *   content_moderation_min_confidence —— 置信度门槛（0~1，默认 0.3）。
 *   content_moderation_labels —— nsfwpy 类别 → 暴露等级映射表（JSON），
 *     仅列 PARTIAL / SUGGESTIVE / EXPLICIT 三个非安全档，例如
 *     {"PARTIAL":["sexy"],"EXPLICIT":["porn","hentai"]}；
 *     留空使用内置映射（sexy→SUGGESTIVE、porn/hentai→EXPLICIT）。
 *   content_moderation_nsfw_labels —— 额外升格为 NSFW 的 nsfwpy 类别（逗号分隔，默认 porn,hentai），
 *     命中即算 NSFW（sexy 属擦边，校验层禁止放入）。
 *
 * 注意：匹配一律按「类别名整名/按段」比较，绝不做裸子串 includes，
 * 避免 `sexy` 命中 `sexual` 之类的误伤。
 */
import type { ModerationViolation } from '../moderation/categories';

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

/** 允许在映射表配置里出现的等级（UNREVIEWED / SAFE 不参与映射） */
export const MAPPABLE_LEVELS: readonly ExposureLevel[] = ['PARTIAL', 'SUGGESTIVE', 'EXPLICIT'];

// ---------------------------------------------------------------- 类别 → 等级

/**
 * 类别名 → 暴露等级规则表。
 *
 * 匹配顺序决定结果（PARTIAL 先于 SUGGESTIVE 再先于 EXPLICIT），
 * 一个类别只匹配第一条命中规则；未命中的类别视为安全/未知（unrelated）。
 */
export interface LabelRule {
  level: ExposureLevel;
  words: string[];
}

export const DEFAULT_LABEL_RULES: LabelRule[] = [
  {
    level: 'SUGGESTIVE',
    words: ['sexy'],
  },
  {
    level: 'EXPLICIT',
    words: ['porn', 'hentai'],
  },
];

/** 默认置信度门槛：低于此值的类别概率视为噪声忽略 */
export const DEFAULT_MIN_CONFIDENCE = 0.3;

/**
 * 默认「直接升格为 NSFW」的类别名（nsfwpy 类别）。
 * 与内置映射一致：porn / hentai 本就会归入 EXPLICIT；sexy 擦边不算。
 */
export const DEFAULT_NSFW_LABELS: readonly string[] = ['porn', 'hentai'];

/** 判定用的可调参数 */
export interface ModerationOptions {
  /** 置信度门槛（0~1） */
  minConfidence: number;
  /** 类别 → 暴露等级映射表 */
  rules: LabelRule[];
}

export const DEFAULT_MODERATION_OPTIONS: ModerationOptions = {
  minConfidence: DEFAULT_MIN_CONFIDENCE,
  rules: DEFAULT_LABEL_RULES,
};

// ---------------------------------------------------------------- 归一化 / 匹配

/**
 * 类别名归一：转小写、连字符与空白统一成下划线、去掉其它非标识符字符。
 * 例："Sexual-Activity" → "sexual_activity"，" Hate " → "hate"
 */
export function normalizeLabel(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 把归一后的名字切成段（`sexual_activity` → ['sexual','activity']） */
function segmentsOf(value: unknown): string[] {
  return normalizeLabel(value)
    .split('_')
    .filter(Boolean);
}

/**
 * 按段匹配：命中条件为 needle 的每一段都连续出现在 name 的段序列里。
 * 这样 `porn` 只匹配独立的 `porn` 段，不会命中 `pornography_xxx` 之外的错位子串，
 * `sexual` 能命中 `sexual_activity`（首段相等等）。
 */
function matchWords(name: string, words: string[]): boolean {
  const nameSegs = segmentsOf(name);
  if (nameSegs.length === 0) return false;
  for (const raw of words) {
    const wordSegs = segmentsOf(raw);
    if (wordSegs.length === 0) continue;
    if (wordSegs.length === 1) {
      if (nameSegs.includes(wordSegs[0])) return true;
      continue;
    }
    for (let i = 0; i + wordSegs.length <= nameSegs.length; i += 1) {
      if (wordSegs.every((seg, k) => nameSegs[i + k] === seg)) return true;
    }
  }
  return false;
}

/**
 * 一个 nsfwpy 类别属于哪个暴露等级（安全/未知类别返回 null）。
 * 按规则表顺序（PARTIAL → SUGGESTIVE → EXPLICIT）取第一条命中。
 */
export function levelOfCategory(
  name: string,
  rules: LabelRule[] = DEFAULT_LABEL_RULES,
): ExposureLevel | null {
  if (!normalizeLabel(name)) return null;
  for (const rule of rules) {
    if (matchWords(name, rule.words)) return rule.level;
  }
  return null;
}

/**
 * 解析后台配置的类别映射表（nsfwpy 类别 → 暴露等级）。
 *
 * 配置值是 JSON，形如：
 *   {"EXPLICIT":["porn","hentai"],"SUGGESTIVE":["sexy"]}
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

  const byLevel = new Map<ExposureLevel, string[]>();
  for (const [level, words] of Object.entries(parsed as Record<string, unknown>)) {
    if (!(MAPPABLE_LEVELS as readonly string[]).includes(level)) continue;
    if (!Array.isArray(words)) continue;
    const list = words.map((w) => normalizeLabel(w)).filter(Boolean);
    if (list.length === 0) continue;
    byLevel.set(level as ExposureLevel, list);
  }
  if (byLevel.size === 0) return null;

  // 输出顺序固定为 PARTIAL → SUGGESTIVE → EXPLICIT，保证「先细分后粗粒度」的定档顺序
  const rules: LabelRule[] = [];
  for (const level of MAPPABLE_LEVELS) {
    const words = byLevel.get(level);
    if (words) rules.push({ level, words });
  }
  return rules.length > 0 ? rules : null;
}

// ---------------------------------------------------------------- 归类

export interface ExposureClassification {
  exposure: ExposureLevel;
  /** 最高暴露等级内的最高类别概率 */
  score: number;
  /** 达到门槛且归入暴露等级的类别（排障/快照用） */
  matched: string[];
  /** 被置信度门槛过滤掉的类别名（排障用） */
  ignored: string[];
  /** 达到门槛但属于安全/未知类别（drawing / neutral 等，不参与分级） */
  unrelated: string[];
}

/**
 * 依据 nsfwpy 返回的类别概率归类暴露等级。
 * - 概率低于站点门槛的类别直接忽略（记入 ignored）
 * - 命中安全/未知类别（drawing / neutral 等）记入 unrelated，不影响等级
 * - 取命中的最高暴露等级；score 取该等级内最高概率
 * - 无任何敏感类别命中 → SAFE（score = 0）
 */
export function classifyExposure(
  scores: Record<string, number>,
  options?: Partial<ModerationOptions>,
): ExposureClassification {
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const rules = options?.rules ?? DEFAULT_LABEL_RULES;

  let best: ExposureLevel = 'SAFE';
  let bestScore = 0;
  const matched: string[] = [];
  const ignored: string[] = [];
  const unrelated: string[] = [];

  for (const [rawName, rawConfidence] of Object.entries(scores ?? {})) {
    const name = normalizeLabel(rawName) || String(rawName ?? '');
    const confidence = Number(rawConfidence);
    if (!Number.isFinite(confidence)) continue;

    if (confidence < minConfidence) {
      ignored.push(name);
      continue;
    }

    const level = levelOfCategory(name, rules);
    if (!level) {
      unrelated.push(name);
      continue;
    }

    matched.push(name);
    if (EXPOSURE_RANK[level] > EXPOSURE_RANK[best]) {
      best = level;
      bestScore = confidence;
    } else if (level === best) {
      bestScore = Math.max(bestScore, confidence);
    }
  }

  return { exposure: best, score: bestScore, matched, ignored, unrelated };
}

/**
 * 该暴露等级是否应把文章标记为 NSFW。
 * NSFW 门槛 = PARTIAL（部分暴露）及以上，即 PARTIAL / EXPLICIT 算 NSFW；
 * SUGGESTIVE（擦边）/ SAFE / UNREVIEWED 不算。
 */
export function isNsfwLevel(level: ExposureLevel): boolean {
  return EXPOSURE_RANK[level] >= EXPOSURE_RANK.PARTIAL;
}

/**
 * 额外升格判定：是否存在达到门槛、且类别名命中 nsfwLabels 的类别。
 * 按段精确匹配（`sexual` 覆盖 `sexual_activity`，不会误伤 `suggestive` / `sexy`）。
 */
export function hasNsfwCategory(
  scores: Record<string, number>,
  nsfwLabels: string[],
  options?: Partial<ModerationOptions>,
): boolean {
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const labels = (nsfwLabels ?? []).map(normalizeLabel).filter(Boolean);
  if (labels.length === 0) return false;

  for (const [rawName, rawConfidence] of Object.entries(scores ?? {})) {
    const confidence = Number(rawConfidence);
    if (!Number.isFinite(confidence) || confidence < minConfidence) continue;
    if (matchWords(rawName, labels)) return true;
  }
  return false;
}

/**
 * 生成「命中的敏感类别」快照（写 media_assets.violations / 审核任务结果用）。
 * 只保留达到门槛且能归入暴露等级的类别，按概率降序。
 */
export function violationSnapshot(
  scores: Record<string, number>,
  options?: Partial<ModerationOptions>,
): ModerationViolation[] {
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  const rules = options?.rules ?? DEFAULT_LABEL_RULES;
  const out: ModerationViolation[] = [];

  for (const [rawName, rawConfidence] of Object.entries(scores ?? {})) {
    const confidence = Number(rawConfidence);
    if (!Number.isFinite(confidence) || confidence < minConfidence) continue;
    const name = normalizeLabel(rawName) || String(rawName ?? '');
    if (!levelOfCategory(name, rules)) continue;
    out.push({ name, confidence });
  }

  return out.sort((a, b) => b.confidence - a.confidence);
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
