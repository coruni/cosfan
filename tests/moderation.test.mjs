import { resolveConfidence, confidenceDefaults } from '../src/lib/media/confidence.ts';
import { DEFAULT_CONFIGS } from '../src/lib/config/defaults.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyExposure,
  decideExposure,
  hasNsfwCategory,
  thresholdFor,
} from '../src/lib/media/exposure.ts';
import { validateConfigItem } from '../src/lib/config/validate.ts';

const options = { minConfidence: 0.9 };
const labels = ['porn', 'hentai'];
const decide = (scores, detections) => decideExposure(scores, options, labels, detections);

test('a weaker sensitive score does not override the winning class or flag an article', () => {
  const scores = { sexy: 0.62, porn: 0.36, neutral: 0.02 };
  for (const minConfidence of [0.3, 0.9]) {
    const result = decideExposure(scores, { minConfidence }, labels);
    assert.equal(result.exposure, 'SUGGESTIVE');
    assert.equal(result.nsfw, false);
    assert.equal(hasNsfwCategory(scores, labels, { minConfidence }), false);
  }
  assert.equal(classifyExposure({ porn: 0.36, neutral: 0.64 }).exposure, 'SAFE');
  assert.equal(classifyExposure({ neutral: 0.64, porn: 0.36 }).exposure, 'SAFE');
  assert.equal(classifyExposure({ porn: 0.5, sexy: 0.5 }).exposure, 'SUGGESTIVE');
});

test('independent thresholds respect equality and custom category maps', () => {
  assert.equal(thresholdFor('SUGGESTIVE', options), 0.3);
  assert.equal(decide({ porn: 0.899 }).nsfw, false);
  assert.equal(decide({ porn: 0.9 }).nsfw, true);
  assert.equal(decide({ hentai: 0.95 }).exposure, 'EXPLICIT');
  assert.equal(
    classifyExposure({ sexy: 0.6 }, { ...options, suggestiveConfidence: 0.7 }).exposure,
    'SAFE',
  );
  assert.equal(
    classifyExposure({ porn: 0.72 }, { ...options, explicitConfidence: 0.7 }).exposure,
    'EXPLICIT',
  );
  assert.equal(
    classifyExposure(
      { sexy: 0.8 },
      { ...options, partialConfidence: 0.8, rules: [{ level: 'PARTIAL', words: ['sexy'] }] },
    ).exposure,
    'PARTIAL',
  );
  assert.ok(validateConfigItem('content_moderation_explicit_confidence', '1.01'));
  assert.equal(validateConfigItem('content_moderation_detector_confidence', ''), null);
});

test('detector requires positive covered evidence to lower a porn classification', () => {
  const scores = { porn: 0.94, sexy: 0.04, neutral: 0.02 };
  for (const evidence of [
    undefined,
    {},
    { FEMALE_BREAST_COVERED: 0.89 },
    { FEMALE_BREAST_COVERED: 0.97, FEMALE_BREAST_EXPOSED: 0.75 },
  ])
    assert.equal(decide(scores, evidence).exposure, 'EXPLICIT');
  const covered = decide(scores, { FEMALE_BREAST_COVERED: 0.97 });
  assert.equal(covered.exposure, 'SUGGESTIVE');
  assert.equal(covered.nsfw, false);
  assert.equal(decide({ hentai: 0.96 }, { FEMALE_BREAST_COVERED: 0.97 }).exposure, 'EXPLICIT');
});

test('detector separates partial and explicit evidence', () => {
  const scores = { sexy: 0.92, neutral: 0.08 };
  const partial = decide(scores, { FEMALE_BREAST_EXPOSED: 0.91 });
  assert.equal(partial.exposure, 'PARTIAL');
  assert.equal(partial.nsfw, true);
  assert.equal(
    decide(scores, { FEMALE_GENITALIA_EXPOSED: 0.94, FEMALE_BREAST_EXPOSED: 0.95 }).exposure,
    'EXPLICIT',
  );
  assert.equal(decide(scores, { BELLY_EXPOSED: 0.96 }).exposure, 'SUGGESTIVE');
});

test('fresh installations, missing settings and cleared fields share the same defaults', () => {
  const expected = {
    minConfidence: 0.9, suggestiveConfidence: 0.3, partialConfidence: 0.9,
    explicitConfidence: 0.9, detectorConfidence: 0.9,
  };
  const seed = Object.fromEntries(DEFAULT_CONFIGS.map(({ key, value }) => [key, value]));
  assert.deepEqual(resolveConfidence(seed), expected);
  assert.deepEqual(resolveConfidence({}), expected);
  for (const value of ['', '  ', null, 'invalid', '-1', '1.1']) {
    const cleared = Object.fromEntries(Object.keys(confidenceDefaults()).map(key => [key, value]));
    assert.deepEqual(resolveConfidence(cleared), expected);
  }
  assert.equal(classifyExposure({ porn: 0.89 }).exposure, 'SAFE');
  assert.equal(classifyExposure({ porn: 0.9 }).exposure, 'EXPLICIT');
});

test('empty overrides inherit the global threshold, including zero', () => {
  const cfg = resolveConfidence({
    content_moderation_min_confidence: '0.8',
    content_moderation_partial_confidence: '',
    content_moderation_explicit_confidence: '0.95',
    content_moderation_detector_confidence: '0',
  });
  assert.equal(cfg.partialConfidence, 0.8);
  assert.equal(cfg.explicitConfidence, 0.95);
  assert.equal(cfg.detectorConfidence, 0);
  assert.equal(confidenceDefaults('0.8').content_moderation_partial_confidence, cfg.partialConfidence);
  assert.equal(confidenceDefaults('0').content_moderation_suggestive_confidence, 0);
});
