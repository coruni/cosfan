/** 旧站点可能仍有这些键。阻止旧客户端恢复已停用的门槛。 */
export const retiredConfidenceKeys = new Set([
  'content_moderation_min_confidence',
  'content_moderation_suggestive_confidence',
  'content_moderation_partial_confidence',
  'content_moderation_explicit_confidence',
  'content_moderation_detector_confidence',
]);
