/**
 * nsfwpy（https://github.com/HG-ha/nsfwpy）输出的固定类别。
 *
 * 服务 `POST /classify` 返回五类概率（和约等于 1）：
 *   drawing / hentai / neutral / porn / sexy
 *
 * 这里只放纯常量与共享类型，不依赖 env / 网络，供识别客户端、暴露分级与配置校验共用。
 */
export const NSFWPY_CATEGORIES = ['drawing', 'hentai', 'neutral', 'porn', 'sexy'] as const;
export type NsfwpyCategory = (typeof NSFWPY_CATEGORIES)[number];

/** 安全类别（不参与暴露分级）；达到门槛也只记为 unrelated */
export const NSFWPY_SAFE_CATEGORIES: readonly NsfwpyCategory[] = ['drawing', 'neutral'];

/** 审核命中类别快照（存 media_assets.violations / moderation_jobs.result） */
export interface ModerationViolation {
  /** nsfwpy 类别名（归一后小写） */
  name: string;
  /** 类别概率 0~1 */
  confidence: number;
}
