DELETE FROM configs WHERE key IN (
  'content_moderation_min_confidence',
  'content_moderation_suggestive_confidence',
  'content_moderation_partial_confidence',
  'content_moderation_explicit_confidence',
  'content_moderation_detector_confidence'
);
