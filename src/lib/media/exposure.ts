/**
 * 暴露等级（图片状态分级）定义与映射。
 *
 * 四级暴露程度，由弱到强：
 *   SAFE（安全） < SUGGESTIVE（擦边） < PARTIAL（部分暴露） < EXPLICIT（明确裸露）
 * 另加 UNREVIEWED（未审）作为初始态。
 *
 * ── 与 openmoderate 的对应关系（这是判定边界的唯一依据）────────────────
 * openmoderate 的 /v1/moderate/json 返回两类东西：
 *   violations[] —— 只有**超过自身阈值**的类别，字段 name / parent / confidence / threshold
 *   labels[]     —— 全量类别及其置信度（含未达阈值的噪声）
 *
 * 其中 `parent` 就是官方分级轴，服务 /v1/categories 给出的真实分层是：
 *
 *   parent=explicit      → nudity、sexual_activity          （擦边以上，算 NSFW）
 *   parent=suggestive    → suggestive                        （擦边，不算 NSFW）
 *   parent=violence      → violence、gore、weapons           （非性相关，不影响 NSFW）
 *   parent=hate          → hate_symbols                      （非性相关）
 *   parent=drugs         → drugs                             （非性相关）
 *   parent=self_harm     → self_harm                         （非性相关）
 *   parent=substances    → alcohol、tobacco                  （非性相关）
 *
 * 所以「擦边及以下不算 NSFW、擦边以上都算 NSFW」在实现上就是：
 *   1. 先按 parent 定档（explicit→EXPLICIT，suggestive→SUGGESTIVE）；
 *   2. parent 缺失或缺省时才回退到 name 关键字表；
 *   3. NSFW 门槛 = PARTIAL 及以上（即只有 EXPLICIT / PARTIAL 命中）。
 *
 * 注意：绝不能把 name 与 parent 拼成一个字符串再做 includes 匹配 ——
 * parent 的取值里本身就含有字面量 "explicit"，拼接后会让**任何** parent=explicit
 * 的类别（哪怕名字无关）都被判成 EXPLICIT，也会让 "sexual" 之类的词根
 * 在 "suggestive" 等无关名字里误命中。
 *
 * 「识别精度」怎么调（后台 系统设置 → 内容）：
 *   content_moderation_min_confidence —— 置信度门槛（0~1，默认 0.3）。
 *     实际门槛取「站点门槛」与「服务自带 threshold」中更严的那个，
 *     所以调低站点门槛也不会让低于服务阈值的噪声生效。
 *   content_moderation_labels —— 名称关键字表（JSON），仅作 parent 缺失时的回退。
 *   content_moderation_nsfw_labels —— 额外升格为 NSFW 的类别名（逗号分隔，按段精确匹配）。
 *   NSFW 门槛：PARTIAL（部分暴露）及以上算，SUGGESTIVE（擦边）/ SAFE 不算。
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

// ---------------------------------------------------------------- 官方分级轴

/**
 * openmoderate 的 parent 取值 → 暴露等级。
 *
 * 只登记**性相关**的两个轴：explicit / suggestive。
 * 其余 parent（violence / hate / drugs / self_harm / substances）不属于成人向分级，
 * 刻意不映射 —— 血腥、暴力、仇恨符号不是「暴露」，不能把文章误标成 NSFW。
 */
export const PARENT_LEVELS: Readonly<Record<string, ExposureLevel>> = {
  explicit: 'EXPLICIT',
  suggestive: 'SUGGESTIVE',
};

/** 服务里属于「非性相关」的 parent，用于排障时区分「看过但无关」与「没识别出」 */
export const NON_SEXUAL_PARENTS: readonly string[] = [
  'violence',
  'hate',
  'drugs',
  'self_harm',
  'substances',
];

// ---------------------------------------------------------------- 回退关键字表

/**
 * 关键字 → 暴露等级（**仅在 parent 缺失或不是已知分级轴时**使用）。
 *
 * 匹配顺序决定结果，必须从强到弱：先 PARTIAL 的细分词，再 EXPLICIT，
 * 这样 `partial_nudity` 会先被 PARTIAL 吃掉，不会因为含有 `nudity` 而误判为 EXPLICIT。
 * 匹配单位是「下划线分段」（见 matchWords），不做裸子串包含。
 */
export interface LabelRule {
  level: ExposureLevel;
  words: string[];
}

export const DEFAULT_LABEL_RULES: LabelRule[] = [
  {
    level: 'PARTIAL',
    words: [
      'partial_nudity',
      'partial',
      'semi_nude',
      'topless',
      'underwear',
      'lingerie',
      'cleavage',
      'visibly_undressed',
    ],
  },
  {
    level: 'SUGGESTIVE',
    words: [
      'suggestive',
      'mildly_suggestive',
      'very_suggestive',
      'bikini',
      'swimwear',
      'swimwear_one_piece',
      'miniskirt',
      'minishort',
      'revealing',
    ],
  },
  {
    level: 'EXPLICIT',
    words: [
      'sexual_activity',
      'sexual_display',
      'sexual',
      'nudity',
      'nude',
      'erotica',
      'explicit',
      'porn',
      'genital',
      'genitals',
      'sex',
      'nsfw',
    ],
  },
];

/** 默认置信度门槛：低于此值的违规视为噪声 */
export const DEFAULT_MIN_CONFIDENCE = 0.3;

/**
 * 默认「直接升格为 NSFW」的类别名。
 *
 * 这里的名字会与 openmoderate 的 name / parent 做**按段精确匹配**，
 * 所以 `sexual` 覆盖 `sexual_activity` / `sexual_display`，
 * 但绝不会误伤 `suggestive`（擦边）。
 */
export const DEFAULT_NSFW_LABELS: readonly string[] = ['nudity', 'sexual_activity', 'sexual_display'];

/** 判定用的可调参数 */
export interface ModerationOptions {
  /** 置信度门槛（0~1） */
  minConfidence: number;
  /** 关键字 → 等级规则（parent 缺失时的回退表） */
  rules: LabelRule[];
}

export const DEFAULT_MODERATION_OPTIONS: ModerationOptions = {
  minConfidence: DEFAULT_MIN_CONFIDENCE,
  rules: DEFAULT_LABEL_RULES,
};

// ---------------------------------------------------------------- 归一化 / 匹配

/**
 * 类别名归一：转小写、连字符与空白统一成下划线、去掉其它非标识符字符。
 * 例："Sexual-Activity" → "sexual_activity"，"Hate Symbols" → "hate_symbols"
 */
export function normalizeLabel(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_')
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 把归一后的名字切成段（`partial_nudity` → ['partial','nudity']） */
function segmentsOf(value: unknown): string[] {
  return normalizeLabel(value)
    .split('_')
    .filter(Boolean);
}

/**
 * 按段匹配：命中条件为 needle 的每一段都连续出现在 name 的段序列里。
 * 这样 `nudity` 不会命中 `partial_nudity` 的「nudity 段之外」的语义错位，
 * 而 `sexual` 又能命中 `sexual_activity`（首段相等）。
 *
 * 说明：`partial_nudity` 含 `nudity` 段，确实会命中 `nudity` 词条 ——
 * 这由规则表的遍历顺序解决（PARTIAL 规则排在 EXPLICIT 之前，先命中即定档）。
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
 * 一条违规属于哪个暴露等级（无法归类返回 null）。
 *
 * 判定顺序（这是边界正确性的关键）：
 *   1. 名称先命中**分级更细**的 PARTIAL 词条（`partial_nudity` 之类），
 *      防止它被 parent=explicit 直接抬到 EXPLICIT；
 *   2. parent 命中官方分级轴 → 直接定档（explicit / suggestive）；
 *   3. parent 属于已知的非性相关轴（violence 等）→ 返回 null，不影响暴露等级；
 *   4. parent 缺失或未知 → 回退名称关键字表；
 *   5. 都不命中 → null。
 */
export function levelOfViolation(
  v: ModerationViolation,
  rules: LabelRule[] = DEFAULT_LABEL_RULES,
): ExposureLevel | null {
  // 1) 细分等级优先：只认 PARTIAL 这一档的词，避免被 parent=explicit 抬级
  const partialRule = rules.find((r) => r.level === 'PARTIAL');
  if (partialRule && matchWords(v.name, partialRule.words)) return 'PARTIAL';

  // 2) 官方分级轴：parent 是权威结论，直接采用
  const parent = normalizeLabel(v.parent);
  const byParent = PARENT_LEVELS[parent];
  if (byParent) return byParent;

  // 3) 已知的非性相关轴：明确「看过但不属于暴露」，不再走名称猜测
  if (NON_SEXUAL_PARENTS.includes(parent)) return null;

  // 4) parent 缺失/未知：回退名称关键字表，按规则表顺序（PARTIAL → SUGGESTIVE → EXPLICIT）
  for (const rule of rules) {
    if (rule.level === 'PARTIAL') continue; // 已在第 1 步处理
    if (matchWords(v.name, rule.words)) return rule.level;
  }
  return null;
}

/**
 * 解析后台配置的名称关键字表。
 *
 * 配置值是 JSON，形如：
 *   {"PARTIAL":["topless"],"SUGGESTIVE":["bikini"],"EXPLICIT":["nudity","sexual_activity"]}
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
    if (!(EXPOSURE_LEVELS as readonly string[]).includes(level)) continue;
    if (level === 'UNREVIEWED') continue;
    if (!Array.isArray(words)) continue;
    const list = words.map((w) => normalizeLabel(w)).filter(Boolean);
    if (list.length === 0) continue;
    byLevel.set(level as ExposureLevel, list);
  }
  if (byLevel.size === 0) return null;

  // 输出顺序固定为 PARTIAL → SUGGESTIVE → EXPLICIT，保证「先细分后粗粒度」的定档顺序
  const order: ExposureLevel[] = ['PARTIAL', 'SUGGESTIVE', 'EXPLICIT'];
  const rules: LabelRule[] = [];
  for (const level of order) {
    const words = byLevel.get(level);
    if (words) rules.push({ level, words });
  }
  return rules.length > 0 ? rules : null;
}

// ---------------------------------------------------------------- 归类

export interface ExposureClassification {
  exposure: ExposureLevel;
  score: number;
  /** 命中的类别名（用于展示/排障） */
  matched: string[];
  /** 被置信度门槛过滤掉的类别名（排障用） */
  ignored: string[];
  /** 命中但属于非性相关类别（暴力/血腥等），用于解释「为什么没标 NSFW」 */
  unrelated: string[];
}

/** 单条违规是否通过置信度门槛 */
function passesGate(v: ModerationViolation, minConfidence: number): boolean {
  const confidence = Number(v.confidence ?? 0);
  if (!Number.isFinite(confidence)) return false;
  // 站点门槛与服务自带 threshold 取更严者：调低站点门槛不会让服务认定的噪声生效
  const serviceThreshold = Number(v.threshold ?? 0);
  const gate = Math.max(
    minConfidence,
    Number.isFinite(serviceThreshold) && serviceThreshold > 0 ? serviceThreshold : 0,
  );
  return confidence >= gate;
}

/**
 * 依据审核违规列表归类暴露等级。
 * - 置信度低于门槛（站点门槛与服务阈值取严）的违规直接忽略
 * - 取命中的最高等级
 * - score 取该等级内最高置信度
 * - 无任何性相关违规 → SAFE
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
  const ignored: string[] = [];
  const unrelated: string[] = [];

  for (const v of violations) {
    const name = normalizeLabel(v.name) || String(v.name ?? '');
    if (!passesGate(v, minConfidence)) {
      ignored.push(name);
      continue;
    }

    const level = levelOfViolation(v, rules);
    if (!level) {
      // 过了门槛却没有性相关归类：暴力/血腥/仇恨等，明确记为「无关」
      unrelated.push(name);
      continue;
    }

    const confidence = Number(v.confidence ?? 0);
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
 * 一条违规是否足以把文章标记为 NSFW。
 *
 * 规则（擦边不入 NSFW，擦边以上算）：
 *  1. 置信度门槛：站点门槛与审核服务自带阈值取更严者，弱命中直接忽略；
 *  2. 满足以下任一即为 NSFW：
 *     a. 归类达到 PARTIAL 及以上（SUGGESTIVE 擦边 / SAFE / 暴力血腥 都不算）；
 *     b. 类别名或 parent 命中后台配置的 nsfwLabels（按段精确匹配：
 *        `sexual` 覆盖 `sexual_activity`，但不会误伤 `suggestive`）。
 */
export function isNsfwViolation(
  v: ModerationViolation,
  nsfwLabels: string[],
  options?: Partial<ModerationOptions>,
): boolean {
  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
  if (!passesGate(v, minConfidence)) return false;

  // (a) 等级判定：parent 已把 explicit / suggestive 分好，这里只认 PARTIAL 以上
  if (isNsfwLevel(classifyExposure([v], options).exposure)) return true;

  // (b) 自定义升格：按段匹配，避免 "sexual" 命中 "suggestive" 之类的子串误伤
  const labels = (nsfwLabels ?? []).map(normalizeLabel).filter(Boolean);
  if (labels.length === 0) return false;
  return matchWords(v.name, labels) || matchWords(v.parent ?? '', labels);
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
