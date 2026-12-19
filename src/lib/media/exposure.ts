/** 图片分级采用固定策略，后台仅保留类别映射与展示方式。 */
export const POLICY_VERSION = 9;
import type { ModerationViolation } from '../moderation/categories';

export const EXPOSURE_LEVELS = [
  'UNREVIEWED',
  'SAFE',
  'SUGGESTIVE',
  'PARTIAL',
  'EXPLICIT',
] as const;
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

/**
 * 默认「直接升格为 NSFW」的类别名（nsfwpy 类别）。
 * 与内置映射一致：porn / hentai 本就会归入 EXPLICIT；sexy 擦边不算。
 */
export const DEFAULT_NSFW_LABELS: readonly string[] = ['porn', 'hentai'];

/** 判定用的可调参数 */
export interface ModerationOptions {
  /** 类别 → 暴露等级映射表 */
  rules: LabelRule[];
}

export const DEFAULT_MODERATION_OPTIONS: ModerationOptions = {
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
  score: number;
  matched: string[];
  ignored: string[];
  unrelated: string[];
}

function validScore(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= 1;
}

// 同分先取较高风险，再按名称排序，结果与服务返回字段的顺序无关。
function outranks(
  score: number,
  level: ExposureLevel,
  name: string,
  best: { score: number; exposure: ExposureLevel; winner: string },
) {
  if (score !== best.score) return score > best.score;
  const delta = EXPOSURE_RANK[level] - EXPOSURE_RANK[best.exposure];
  return delta > 0 || (delta === 0 && name < best.winner);
}

export function classifyExposure(
  scores: Record<string, number>,
  options: Partial<ModerationOptions> = {},
): ExposureClassification {
  const result: ExposureClassification = {
    exposure: 'UNREVIEWED',
    winner: '',
    score: 0,
    matched: [],
    ignored: [],
    unrelated: [],
  };
  for (const [raw, score] of Object.entries(scores)) {
    const name = normalizeLabel(raw);
    const mapped = levelOfCategory(name, options.rules) ?? levelOfCategory(name);
    if (!validScore(score) || (!mapped && name !== 'drawing' && name !== 'neutral')) {
      result.ignored.push(name);
      continue;
    }
    const exposure = mapped ?? 'SAFE';
    if (!mapped) result.unrelated.push(name);
    if (outranks(score, exposure, name, result)) {
      if (result.matched.length) result.ignored.push(result.winner);
      Object.assign(result, { winner: name, score, exposure, matched: mapped ? [name] : [] });
    } else if (mapped) result.ignored.push(name);
  }
  return result;
}

// 只比较与分级有关的部位。脸、腹部、腋下、脚部等无法证明有无遮挡或与 NSFW 无关。
//
// NudeNet 3.4.2 实际输出 18 个标签，参与分级的只有 10 个：
//   裸露：FEMALE_GENITALIA_EXPOSED / MALE_GENITALIA_EXPOSED / ANUS_EXPOSED → EXPLICIT
//         FEMALE_BREAST_EXPOSED / MALE_BREAST_EXPOSED / BUTTOCKS_EXPOSED → SUGGESTIVE（近似）
//   遮挡：FEMALE_GENITALIA_COVERED / ANUS_COVERED / FEMALE_BREAST_COVERED / BUTTOCKS_COVERED → SUGGESTIVE
// 其余 FACE_* / BELLY_* / ARMPITS_* / FEET_* 不进入判定表（视为无关标签）。
const anatomy: Record<string, ExposureLevel> = {
  FEMALE_GENITALIA_EXPOSED: 'EXPLICIT',
  MALE_GENITALIA_EXPOSED: 'EXPLICIT',
  ANUS_EXPOSED: 'EXPLICIT',
  // 兼容别名：NudeNet 3.4.2 不输出，保留给以后可能接入的其它部位模型。
  PUSSY: 'EXPLICIT',
  NIPPLE: 'PARTIAL',
  NIPPLE_EXPOSED: 'PARTIAL',
  // 胸部裸露只是近似标签：NudeNet 的 FEMALE_BREAST_EXPOSED 表示该区域没有整片衣物遮挡，
  // 只穿内衣/比基尼也可能命中，无法证明乳头实际可见，因此单独命中只算擦边（非 NSFW）。
  FEMALE_BREAST_EXPOSED: 'SUGGESTIVE',
  MALE_BREAST_EXPOSED: 'SUGGESTIVE',
  BUTTOCKS_EXPOSED: 'SUGGESTIVE',
  FEMALE_BREAST_COVERED: 'SUGGESTIVE',
  BUTTOCKS_COVERED: 'SUGGESTIVE',
  FEMALE_GENITALIA_COVERED: 'SUGGESTIVE',
  ANUS_COVERED: 'SUGGESTIVE',
};

/** 只能说明部位未被整体遮挡、无法证明露点的近似标签（典型：仅穿内衣） */
const APPROXIMATE_EXPOSURE = new Set(['FEMALE_BREAST_EXPOSED', 'MALE_BREAST_EXPOSED']);

export function decideExposure(
  scores: Record<string, number>,
  options: Partial<ModerationOptions>,
  nsfwLabels: string[],
  detections?: Record<string, number>,
) {
  const cls = classifyExposure(scores, options);
  let detector: { winner: string; exposure: ExposureLevel; score: number } | undefined;
  for (const [raw, score] of Object.entries(detections ?? {})) {
    const winner = raw.trim().toUpperCase();
    const exposure = anatomy[winner];
    if (!exposure || !validScore(score)) continue;
    // 敏感裸露优先，组内按最高分定级，避免被更高分的遮挡或臀部标签抵消。
    if (detector) {
      const sensitive = isNsfwLevel(exposure);
      if (sensitive === isNsfwLevel(detector.exposure)) {
        if (!outranks(score, exposure, winner, detector)) continue;
      } else if (!sensitive) continue;
    }
    detector = { winner, exposure, score };
  }
  const decision = (exposure: ExposureLevel, reason: string, useDetector = false) => ({
    original: cls.winner,
    detector: detector?.winner,
    winner: useDetector && detector ? detector.winner : cls.winner,
    score: useDetector && detector ? detector.score : cls.score,
    exposure,
    reason,
    nsfw: isNsfwLevel(exposure) || (reason !== 'pornUnconfirmed' && !useDetector && promotesWinner(cls, nsfwLabels)),
  });
  if (!cls.winner) throw new Error('主模型没有返回有效分类');
  if (!detector) {
    // 空结果或仅有无关部位代表检测已完成，undefined 代表没有取得部位结果。
    if (detections && cls.winner === 'porn' && cls.exposure === 'EXPLICIT') {
      return decision('SUGGESTIVE', 'pornUnconfirmed');
    }
    return decision(cls.exposure, 'top');
  }
  const sensitive = cls.exposure === 'EXPLICIT' || cls.exposure === 'PARTIAL';
  // 近似标签（胸部无整片遮挡，可能只是内衣）单独出现不判 NSFW：
  // 主模型明确裸露时两者相互印证保留原等级，其余情况一律按擦边处理。
  if (APPROXIMATE_EXPOSURE.has(detector.winner)) {
    if (cls.exposure === 'EXPLICIT') return decision('EXPLICIT', 'corroborated');
    if (cls.exposure === 'PARTIAL') return decision('PARTIAL', 'consistent');
    return decision('SUGGESTIVE', 'breastOnly', true);
  }
  if (detector.winner === 'BUTTOCKS_EXPOSED') return decision('SUGGESTIVE', 'buttocksOnly', true);
  if (detector.exposure === 'SUGGESTIVE') {
    if (sensitive) return decision('SUGGESTIVE', 'coveredTop', true);
    return decision(cls.exposure, 'consistent');
  }
  // 明确的敏感部位证据直接定级，即使主模型认为安全或擦边。
  return decision(detector.exposure, 'sensitiveTop', true);
}

/** 旧版 REVIEW 与 PARTIAL 同级，读取时保留原有 NSFW 保护。 */
export function storedExposure(value: unknown): ExposureLevel {
  if (value === 'REVIEW') return 'PARTIAL';
  return EXPOSURE_LEVELS.find(level => level === value) ?? 'UNREVIEWED';
}

export function isNsfwLevel(level: string): boolean {
  return storedExposure(level) === 'PARTIAL' || level === 'EXPLICIT';
}

export function hasNsfwCategory(
  scores: Record<string, number>,
  labels: string[],
  options?: Partial<ModerationOptions>,
) {
  return promotesWinner(classifyExposure(scores, options), labels);
}

function promotesWinner(cls: ExposureClassification, labels: string[]) {
  return !!cls.winner && matchWords(cls.winner, labels);
}

/** 保存主模型胜出的敏感类别，完整分数保留在审核快照中。 */
export function violationSnapshot(
  scores: Record<string, number>,
  options?: Partial<ModerationOptions>,
): ModerationViolation[] {
  const cls = classifyExposure(scores, options);
  return cls.matched.map((name) => ({ name, confidence: cls.score }));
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
  return (locale === 'en' ? en : zh)[storedExposure(level)];
}
