/** 后台预览和审核任务共用同一套门槛。空值表示继承，显式 0 仍然有效。 */
export const DEFAULT_MIN_CONFIDENCE = 0.9;
export const DEFAULT_DETECTOR_CONFIDENCE = 0.9;
export const DEFAULT_SUGGESTIVE_CONFIDENCE = 0.3;

function confidence(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return fallback;
  if (String(raw).trim() === '') return fallback;
  const value = Number(raw);
  return value >= 0 && value <= 1 ? value : fallback;
}

export function resolveConfidence(config: Record<string, unknown> = {}) {
  const minConfidence = confidence(config.content_moderation_min_confidence, DEFAULT_MIN_CONFIDENCE);
  return {
    minConfidence,
    suggestiveConfidence: confidence(
      config.content_moderation_suggestive_confidence,
      Math.min(minConfidence, DEFAULT_SUGGESTIVE_CONFIDENCE),
    ),
    partialConfidence: confidence(config.content_moderation_partial_confidence, minConfidence),
    explicitConfidence: confidence(config.content_moderation_explicit_confidence, minConfidence),
    detectorConfidence: confidence(config.content_moderation_detector_confidence, DEFAULT_DETECTOR_CONFIDENCE),
  };
}

export function confidenceDefaults(globalValue?: string): Record<string, number> {
  const defaults = resolveConfidence({ content_moderation_min_confidence: globalValue });
  return {
    content_moderation_min_confidence: DEFAULT_MIN_CONFIDENCE,
    content_moderation_suggestive_confidence: defaults.suggestiveConfidence,
    content_moderation_partial_confidence: defaults.partialConfidence,
    content_moderation_explicit_confidence: defaults.explicitConfidence,
    content_moderation_detector_confidence: defaults.detectorConfidence,
  };
}
