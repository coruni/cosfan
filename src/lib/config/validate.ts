/**
 * 后台系统设置的取值校验。
 *
 * 背景：配置表可以存任意字符串，很多键是「读侧解析失败就静默回退默认值」。
 * 结果是管理员填了非法值（比如暴露等级关键字表写坏了 JSON、置信度填成 5、
 * 阈值填了不存在的等级），保存“成功”但实际完全不生效，还查不出原因。
 *
 * 这里把「保存时就拒绝」的校验集中到一个纯函数里：
 *   - 返回 null 表示通过；
 *   - 返回字符串表示错误原因（由接口直接回给后台表单）。
 *
 * 纯函数、不依赖数据库，方便单测。
 */
import { EXPOSURE_LEVELS, parseLabelRules } from '../media/exposure';
import { BLUR_THRESHOLD_VALUES } from '../media/bake';

/** 置信度类配置必须在 [0,1] */
function checkUnitInterval(key: string, raw: string): string | null {
  if (raw === '' || raw === undefined || raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return `${key} 必须是 0~1 之间的数字，实际为「${raw}」`;
  if (n < 0 || n > 1) return `${key} 必须落在 0~1，实际为 ${n}`;
  return null;
}

/**
 * 校验单个配置项。未知键一律放行（仓库里几百个配置项，不该在这里兜底）。
 */
export function validateConfigItem(key: string, rawValue: string): string | null {
  const value = rawValue ?? '';

  switch (key) {
    case 'content_moderation_min_confidence':
      return checkUnitInterval(key, value.trim());

    case 'content_nsfw_blur_min_exposure': {
      const v = value.trim().toUpperCase();
      if (!v) return null;
      if (!BLUR_THRESHOLD_VALUES.includes(v as (typeof BLUR_THRESHOLD_VALUES)[number])) {
        return `content_nsfw_blur_min_exposure 只能是 ${BLUR_THRESHOLD_VALUES.join(' / ')}，实际为「${value}」`;
      }
      return null;
    }

    case 'content_moderation_labels': {
      // 留空 = 用内置表，合法
      if (value.trim() === '') return null;

      // 先校验结构：必须是 JSON 对象
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return `content_moderation_labels 需要 JSON，形如 {"PARTIAL":["topless"],"SUGGESTIVE":["bikini"],"EXPLICIT":["nudity"]}；当前值无法解析`;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return 'content_moderation_labels 必须是 JSON 对象，形如 {"PARTIAL":[...],"EXPLICIT":[...]}';
      }

      // 再校验等级键：拼错的键（如 EXPLICT）会被读取时静默忽略，必须明确拒绝
      const entries = Object.entries(parsed as Record<string, unknown>);
      const badKeys = entries
        .map(([k]) => k)
        .filter((k) => !(EXPOSURE_LEVELS as readonly string[]).includes(k) || k === 'UNREVIEWED');
      if (badKeys.length > 0) {
        return `content_moderation_labels 含非法等级键：${badKeys.join(', ')}（只允许 SAFE / SUGGESTIVE / PARTIAL / EXPLICIT）`;
      }

      // 词表必须是非空数组，否则该项配置等于没写
      const emptyLevels = entries
        .filter(([, words]) => !Array.isArray(words) || words.length === 0)
        .map(([level]) => level);
      if (emptyLevels.length > 0) {
        return `content_moderation_labels 中 ${emptyLevels.join(', ')} 的词表为空或不是数组`;
      }
      const rules = parseLabelRules(value);
      if (!rules) return 'content_moderation_labels 无法解析为有效规则表';
      return null;
    }

    case 'content_moderation_nsfw_labels': {
      // 留空 = 用环境变量默认值，合法。填了则只允许形状正确的类别名
      if (value.trim() === '') return null;
      const items = value.split(',').map((s) => s.trim()).filter(Boolean);
      if (items.length === 0) return null;
      const bad = items.filter((name) => !/^[a-zA-Z0-9_-]+$/.test(name));
      if (bad.length > 0) {
        return `content_moderation_nsfw_labels 含非法类别名：${bad.join(', ')}`;
      }
      // 擦边不升格 NSFW：命中 suggestive 会导致「擦边以上才算」的边界被破坏，明确拒绝
      const sneaky = items.filter((n) => n.toLowerCase().replace(/[\s-]+/g, '_') === 'suggestive');
      if (sneaky.length > 0) {
        return `content_moderation_nsfw_labels 不能包含 suggestive（擦边不计 NSFW）`;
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
  return null;
}
