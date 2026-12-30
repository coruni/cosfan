/**
 * 后台系统设置的取值校验。
 *
 * 背景：配置表可以存任意字符串，很多键是「读侧解析失败就静默回退默认值」。
 * 结果是管理员填了非法值（比如暴露等级映射表写坏了 JSON、置信度填成 5、
 * 阈值填了不存在的等级），保存“成功”但实际完全不生效，还查不出原因。
 *
 * 这里把「保存时就拒绝」的校验集中到一个纯函数里：
 *   - 返回 null 表示通过；
 *   - 返回字符串表示错误原因（由接口直接回给后台表单）。
 *
 * 纯函数、不依赖数据库，方便单测。
 */
import { retiredConfidenceKeys } from './retired';
import { isIndexNowKey } from '../indexnow';
import { MAPPABLE_LEVELS, normalizeLabel, parseLabelRules } from '../media/exposure';
import { BLUR_THRESHOLD_VALUES } from '../media/bake';
import {
  NSFWPY_CATEGORIES,
  NSFWPY_SAFE_CATEGORIES,
  type NsfwpyCategory,
} from '../moderation/categories';

const CATEGORY_HINT = NSFWPY_CATEGORIES.join(' / ');

/** 置信度类配置必须在 [0,1] */
function checkUnitInterval(key: string, raw: string): string | null {
  if (raw === '' || raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return `${key} 必须是 0~1 之间的数字，实际为「${raw}」`;
  if (n < 0 || n > 1) return `${key} 必须落在 0~1，实际为 ${n}`;
  return null;
}

function isNsfwpyCategory(value: string): value is NsfwpyCategory {
  return (NSFWPY_CATEGORIES as readonly string[]).includes(value);
}

/**
 * 校验单个配置项。未知键一律放行（仓库里几百个配置项，不该在这里兜底）。
 */
export function validateConfigItem(key: string, rawValue: string): string | null {
  const value = rawValue ?? '';

  if (retiredConfidenceKeys.has(key)) return '图片审核门槛已由系统管理，请刷新页面。';
  switch (key) {
    case 'commission_rate':
      return checkUnitInterval(key, value.trim());
    case 'membership_preview_images':
    case 'membership_day_points':
    case 'membership_gallery_points':
      return /^\d+$/.test(value) && Number(value) <= 2147483647 ? null : '请输入 0 到 2147483647 的整数';
    case 'invite_code_expire_days':
      return /^\d+$/.test(value) && Number(value) <= 3650 ? null : '请输入 0 到 3650 的整数';
    case 'app_latest_version': return /^\d+\.\d+\.\d+$/.test(value)?null:'请输入版本号 x.y.z';
    case 'app_download_url':
      return !value || (/^https?:\/\//i.test(value) && URL.canParse(value))
        ? null
        : '请填写有效的 HTTP 或 HTTPS 地址';
    case 'seo_indexnow_enabled':
      return ['true', 'false', '0', '1'].includes(value) ? null : '请选择是否启用 IndexNow';
    case 'seo_indexnow_key':
      return !value.trim() || isIndexNowKey(value.trim())
        ? null
        : 'IndexNow 密钥须为 8 到 128 个英文字母、数字或连字符';

    case 'content_nsfw_blur_min_exposure': {
      const v = value.trim().toUpperCase();
      if (!v) return null;
      if (!BLUR_THRESHOLD_VALUES.includes(v as (typeof BLUR_THRESHOLD_VALUES)[number])) {
        return `content_nsfw_blur_min_exposure 只能是 ${BLUR_THRESHOLD_VALUES.join(' / ')}，实际为「${value}」`;
      }
      return null;
    }

    case 'content_moderation_labels': {
      // 留空 = 用内置映射表，合法
      if (value.trim() === '') return null;

      // 先校验结构：必须是 JSON 对象
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return `content_moderation_labels 需要 JSON，形如 {"EXPLICIT":["porn","hentai"],"SUGGESTIVE":["sexy"]}；当前值无法解析`;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return 'content_moderation_labels 必须是 JSON 对象，形如 {"EXPLICIT":["porn","hentai"],"SUGGESTIVE":["sexy"]}';
      }

      // 再校验等级键：拼错的键（如 EXPLICT）会被读取时静默忽略，必须明确拒绝
      const entries = Object.entries(parsed as Record<string, unknown>);
      const badKeys = entries
        .map(([k]) => k)
        .filter((k) => !(MAPPABLE_LEVELS as readonly string[]).includes(k));
      if (badKeys.length > 0) {
        return `content_moderation_labels 含非法等级键：${badKeys.join(', ')}（只允许 ${MAPPABLE_LEVELS.join(' / ')}）`;
      }

      // 词表必须是非空数组，否则该项配置等于没写
      const emptyLevels = entries
        .filter(([, words]) => !Array.isArray(words) || words.length === 0)
        .map(([level]) => level);
      if (emptyLevels.length > 0) {
        return `content_moderation_labels 中 ${emptyLevels.join(', ')} 的类别表为空或不是数组`;
      }

      // 类别名必须是 nsfwpy 固定五类之一，拼错会静默不生效
      const badWords: string[] = [];
      for (const [, words] of entries) {
        for (const word of words as unknown[]) {
          const normalized = normalizeLabel(word);
          if (!isNsfwpyCategory(normalized)) badWords.push(String(word));
        }
      }
      if (badWords.length > 0) {
        return `content_moderation_labels 含未知 nsfwpy 类别：${badWords.join(', ')}（可选 ${CATEGORY_HINT}）`;
      }

      const rules = parseLabelRules(value);
      if (!rules) return 'content_moderation_labels 无法解析为有效规则表';
      return null;
    }

    case 'content_moderation_nsfw_labels': {
      // 留空 = 用环境变量默认值（porn,hentai），合法
      if (value.trim() === '') return null;
      const items = value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) return null;

      const normalized = items.map((name) => normalizeLabel(name));
      const unknown = items.filter((_, i) => !isNsfwpyCategory(normalized[i]));
      if (unknown.length > 0) {
        return `content_moderation_nsfw_labels 含未知 nsfwpy 类别：${unknown.join(', ')}（可选 ${CATEGORY_HINT}）`;
      }
      // 擦边不升格 NSFW：sexy 属 SUGGESTIVE，放进来会破坏「擦边不算 NSFW」的边界
      if (normalized.includes('sexy')) {
        return 'content_moderation_nsfw_labels 不能包含 sexy（sexy 属擦边，不计 NSFW；如需改判请调整 content_moderation_labels）';
      }
      // 安全类别没有升格意义
      const safe = items.filter((_, i) =>
        NSFWPY_SAFE_CATEGORIES.includes(normalized[i] as NsfwpyCategory),
      );
      if (safe.length > 0) {
        return `content_moderation_nsfw_labels 不能包含安全类别：${safe.join(', ')}`;
      }
      return null;
    }

    default:
      return null;
  }
}

/** 批量校验，返回第一条错误 */
export function validateConfigItems(
  items: Array<{ key: string; value?: string }>,
): { key: string; message: string } | null {
  for (const item of items) {
    const error = validateConfigItem(item.key, item.value ?? '');
    if (error) return { key: item.key, message: error };
  }
  const indexNowEnabled = items.find(item => item.key === 'seo_indexnow_enabled')?.value;
  const indexNowKey = items.find(item => item.key === 'seo_indexnow_key');
  if (['true', '1'].includes(indexNowEnabled ?? '') && indexNowKey && !indexNowKey.value?.trim()) {
    return { key: indexNowKey.key, message: '请填写 IndexNow 验证密钥' };
  }
  return null;
}
