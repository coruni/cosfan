/**
 * 暴露等级（图片状态分级）与 nsfwpy 识别结果的映射。
 *
 * 四级暴露程度，由弱到强：
 *   SAFE（安全） < SUGGESTIVE（擦边） < PARTIAL（部分暴露） < EXPLICIT（明确裸露）
 * 另加 UNREVIEWED（未审）作为初始态。
 *
 * ── nsfwpy 初判映射（可选 NudeNet 复核）──────────────────────
 * nsfwpy 的 POST /classify 返回五类概率（和约等于 1）：
 *   porn     → EXPLICIT（明确裸露，算 NSFW）
 *   hentai   → EXPLICIT（动漫色情，算 NSFW）
 *   sexy     → SUGGESTIVE（擦边/性感，不算 NSFW）
 *   drawing  → 安全
 *   neutral  → 安全
 *
 * NSFW 门槛 = PARTIAL 及以上（即 EXPLICIT / PARTIAL 命中）；SUGGESTIVE 擦边不算。
 * 由于 nsfwpy 不自带每类阈值，置信度门槛由站点配置 content_moderation_min_confidence
 * （0~1，默认 0.9）决定：低于门槛的概率视为噪声忽略。
 *
 * 「识别精度」怎么调（后台 系统设置 → 内容）：
 *   content_moderation_min_confidence —— 置信度门槛（0~1，默认 0.9）。
 *   content_moderation_labels —— nsfwpy 类别 → 暴露等级映射表（JSON），
 *     仅列 PARTIAL / SUGGESTIVE / EXPLICIT 三个非安全档，例如
 *     {"PARTIAL":["sexy"],"EXPLICIT":["porn","hentai"]}；
 *     留空使用内置映射（sexy→SUGGESTIVE、porn/hentai→EXPLICIT）。
 *   content_moderation_nsfw_labels —— 额外升格为 NSFW 的 nsfwpy 类别（逗号分隔，默认 porn,hentai），
 *     仅最终胜出且达标时升格 NSFW（sexy 属擦边，校验层禁止放入）。
 *
 * 注意：匹配一律按「类别名整名/按段」比较，绝不做裸子串 includes，
 * 避免 `sexy` 命中 `sexual` 之类的误伤。
 */
import { DEFAULT_MIN_CONFIDENCE, DEFAULT_DETECTOR_CONFIDENCE, DEFAULT_SUGGESTIVE_CONFIDENCE } from './confidence';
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
export { DEFAULT_MIN_CONFIDENCE };

/**
 * 默认「直接升格为 NSFW」的类别名（nsfwpy 类别）。
 * 与内置映射一致：porn / hentai 本就会归入 EXPLICIT；sexy 擦边不算。
 */
export const DEFAULT_NSFW_LABELS: readonly string[] = ['porn', 'hentai'];

/** 判定用的可调参数 */
export interface ModerationOptions {
  /** 置信度门槛（0~1） */
  minConfidence: number;
  suggestiveConfidence?: number;
  partialConfidence?: number;
  explicitConfidence?: number;
  detectorConfidence?: number;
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
  return normalizeLabel(value).split('_').filter(Boolean);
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
  winner: string;
  /** 决定最终等级的类别概率 */
  score: number;
  /** 达到门槛且归入暴露等级的类别（排障/快照用） */
  matched: string[];
  /** 被置信度门槛过滤掉的类别名（排障用） */
  ignored: string[];
  /** 安全和未知类别，只有 drawing / neutral 参与安全类比较 */
  unrelated: string[];
}

export function thresholdFor(level: ExposureLevel, options: Partial<ModerationOptions> = {}) {
  const base = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  if (level === 'SUGGESTIVE') return options.suggestiveConfidence ?? Math.min(base, DEFAULT_SUGGESTIVE_CONFIDENCE);
  if (level === 'PARTIAL') return options.partialConfidence ?? base;
  if (level === 'EXPLICIT') return options.explicitConfidence ?? base;
  return 0;
}

// 五类概率互相竞争，选择达标且分数最高的标签。相同概率优先采用较低等级。
export function classifyExposure(
  scores: Record<string, number>,
  options: Partial<ModerationOptions> = {},
): ExposureClassification {
  const result: ExposureClassification = {
    exposure: 'SAFE',
    winner: '',
    score: 0,
    matched: [],
    ignored: [],
    unrelated: [],
  };
  for (const [raw, confidence] of Object.entries(scores)) {
    const name = normalizeLabel(raw);
    const level = levelOfCategory(name, options.rules) ?? 'SAFE';
    if (
      !Number.isFinite(confidence) ||
      confidence <= 0 ||
      confidence > 1 ||
      confidence < thresholdFor(level, options)
    ) {
      result.ignored.push(name);
      continue;
    }
    if (level === 'SAFE') {
      result.unrelated.push(name);
      if (name !== 'drawing' && name !== 'neutral') continue;
    } else result.matched.push(name);
    if (
      confidence > result.score ||
      (confidence === result.score && EXPOSURE_RANK[level] < EXPOSURE_RANK[result.exposure])
    ) {
      result.winner = name;
      result.exposure = level;
      result.score = confidence;
    }
  }
  return result;
}

export function decideExposure(
  scores: Record<string, number>,
  options: Partial<ModerationOptions>,
  nsfwLabels: string[],
  detections?: Record<string, number>,
) {
  const cls = classifyExposure(scores, options);
  let { winner, exposure, score } = cls;
  const detectorThreshold = options.detectorConfidence ?? DEFAULT_DETECTOR_CONFIDENCE;
  const detected = detections ?? {};
  const evidence = (names: string[]) =>
    names
      .filter(
        (n) =>
          Number.isFinite(detected[n]) &&
          detected[n] > 0 &&
          detected[n] <= 1 &&
          detected[n] >= detectorThreshold,
      )
      .sort((a, b) => detected[b] - detected[a])[0];
  const intimate = ['FEMALE_GENITALIA_EXPOSED', 'MALE_GENITALIA_EXPOSED', 'ANUS_EXPOSED'];
  const partialLabels = ['FEMALE_BREAST_EXPOSED', 'BUTTOCKS_EXPOSED'];
  const conflicting = [...intimate, ...partialLabels].some((k) => detected[k] > 0);
  const explicit = evidence(intimate);
  const partial = evidence(partialLabels);
  const covered = evidence(['FEMALE_BREAST_COVERED']);
  const original = winner;
  // 无检测结果或检测服务不可用时保留原分级。仅对照片类 porn 做有遮挡的交叉确认。
  if (explicit || partial) {
    winner = explicit || partial;
    exposure = explicit ? 'EXPLICIT' : 'PARTIAL';
    score = detected[winner];
  } else if (covered && original === 'porn' && !conflicting) {
    winner = covered;
    exposure = 'SUGGESTIVE';
    score = detected[winner];
  }
  const nsfw =
    isNsfwLevel(exposure) || (winner === original && promotesWinner(cls, nsfwLabels, options));
  return { winner, original, exposure, score, nsfw };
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
  return promotesWinner(classifyExposure(scores, options), nsfwLabels, options);
}
function promotesWinner(
  cls: ExposureClassification,
  nsfwLabels: string[],
  options?: Partial<ModerationOptions>,
) {
  return (
    Boolean(cls.winner) &&
    !['sexy', 'neutral', 'drawing'].includes(cls.winner) &&
    cls.score >= (options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE) &&
    matchWords(cls.winner, nsfwLabels)
  );
}

/**
 * 生成「命中的敏感类别」快照（写 media_assets.violations / 审核任务结果用）。
 * 只保留达到门槛且能归入暴露等级的类别，按概率降序。
 */
export function violationSnapshot(
  scores: Record<string, number>,
  options?: Partial<ModerationOptions>,
): ModerationViolation[] {
  const rules = options?.rules ?? DEFAULT_LABEL_RULES;
  const out: ModerationViolation[] = [];

  for (const [rawName, rawConfidence] of Object.entries(scores ?? {})) {
    const confidence = Number(rawConfidence);
    if (!Number.isFinite(confidence) || confidence <= 0 || confidence > 1) continue;
    const name = normalizeLabel(rawName) || String(rawName ?? '');
    const level = levelOfCategory(name, rules);
    if (!level || confidence < thresholdFor(level, options)) continue;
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
