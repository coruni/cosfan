import { retiredConfidenceKeys } from '../src/lib/config/retired.ts';
import { isBakeEligible } from '../src/lib/media/bake.ts';
import { DEFAULT_CONFIGS } from '../src/lib/config/defaults.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXPOSURE_LEVELS, storedExposure, classifyExposure, decideExposure, hasNsfwCategory, isNsfwLevel } from '../src/lib/media/exposure.ts';
import { validateConfigItem } from '../src/lib/config/validate.ts';

const labels = ['porn', 'hentai'];
const decide = (scores, detections) => decideExposure(scores, {}, labels, detections);

test('partial exposure is NSFW even without promoted labels or a second model', () => {
  assert.equal(isNsfwLevel('PARTIAL'), true);
  assert.equal(isNsfwLevel('SUGGESTIVE'), false);
  const options = { rules: [{ level: 'PARTIAL', words: ['sexy'] }] };
  const result = decideExposure({ sexy: 0.55, neutral: 0.45 }, options, []);
  assert.equal(result.exposure, 'PARTIAL');
  assert.equal(result.nsfw, true);
});

test('reported scores require protection even without the second model', () => {
  const scores = { hentai: 0.7137, porn: 0.1412, sexy: 0.0523, neutral: 0.0494, drawing: 0.0434 };
  const detections = {
    BELLY_EXPOSED: 0.7441,
    FACE_FEMALE: 0.6522,
    FEMALE_BREAST_EXPOSED: 0.5374,
    FEMALE_GENITALIA_EXPOSED: 0.5091,
    FEMALE_BREAST_COVERED: 0.3595,
  };
  const result = decide(scores, detections);
  assert.equal(result.exposure, 'EXPLICIT');
  assert.equal(result.winner, 'FEMALE_GENITALIA_EXPOSED');
  assert.equal(result.reason, 'sensitiveTop');
  assert.equal(result.nsfw, true);
  assert.equal(isBakeEligible(result.exposure, 'PARTIAL'), true);
  assert.equal(decide(scores).exposure, 'EXPLICIT');
  assert.equal(decide(scores).nsfw, true);
  assert.equal(isBakeEligible('REVIEW', 'EXPLICIT'), true);
  assert.equal(isBakeEligible('REVIEW', 'OFF'), false);
});

test('only four final grades are selectable and old records keep NSFW protection', () => {
  assert.deepEqual(EXPOSURE_LEVELS.filter(level => level !== 'UNREVIEWED'), ['SAFE', 'SUGGESTIVE', 'PARTIAL', 'EXPLICIT']);
  assert.equal(storedExposure('REVIEW'), 'PARTIAL');
  assert.equal(isNsfwLevel('REVIEW'), true);
});

test('real-photo porn prediction is suggestive when NudeNet finds no relevant anatomy', () => {
  const scores = { porn: 0.87097406, neutral: 0.1056287, sexy: 0.02046034, hentai: 0.00276814, drawing: 0.00016873 };
  for (const detections of [{}, { FACE_FEMALE: 0.37358007 }]) {
    const result = decide(scores, detections);
    assert.equal(result.original, 'porn');
    assert.equal(result.exposure, 'SUGGESTIVE');
    assert.equal(result.nsfw, false);
  }
  assert.equal(decide(scores).nsfw, true);
  assert.equal(decide(scores, { FEMALE_GENITALIA_EXPOSED: 0.4 }).exposure, 'EXPLICIT');
});

test('empty, unrelated and covered-only detections cannot confirm a primary NSFW result', () => {
  const detections = [{}, { FACE_FEMALE: 0.8 }, { FEMALE_BREAST_COVERED: 0.8 }];
  for (const parts of detections) {
    for (const result of [
      decide({ hentai: 0.9 }, parts),
      decideExposure({ sexy: 0.8 }, { rules: [{ level: 'PARTIAL', words: ['sexy'] }] }, [], parts),
      decideExposure({ sexy: 0.8 }, {}, ['sexy'], parts),
    ]) {
      assert.equal(result.exposure, 'SUGGESTIVE');
      assert.equal(result.nsfw, false);
    }
  }
});

test('safe and suggestive winners survive weaker signals', () => {
  const scores = { sexy: 0.62, porn: 0.36, neutral: 0.02 };
  assert.equal(decide(scores).exposure, 'SUGGESTIVE');
  assert.equal(decide(scores).nsfw, false);
  assert.equal(hasNsfwCategory(scores, labels), false);
  assert.equal(decide({ neutral: 0.64, porn: 0.36 }).exposure, 'SAFE');
  assert.equal(decide({ neutral: 0.32, drawing: 0.38, porn: 0.3 }).exposure, 'SAFE');
});

test('only rank matters, no accumulation or minimum probability', () => {
  assert.equal(decide({ neutral: 0.34, porn: 0.33, hentai: 0.33 }).exposure, 'SAFE');
  assert.equal(
    decide({ porn: 0.22, sexy: 0.21, neutral: 0.2, drawing: 0.19, hentai: 0.18 }).exposure,
    'EXPLICIT',
  );
  assert.equal(
    decide({ sexy: 0.22, porn: 0.21, neutral: 0.2, drawing: 0.19, hentai: 0.18 }).exposure,
    'SUGGESTIVE',
  );
  assert.equal(
    classifyExposure({ sexy: 0.02 }, { rules: [{ level: 'PARTIAL', words: ['sexy'] }] }).exposure,
    'PARTIAL',
  );
  for (const scores of [{}, { neutral: 0 }, { porn: NaN }, { unknown: 1 }])
    assert.throws(() => decide(scores), /主模型没有返回有效分类/);
  for (const scores of [
    { porn: 0.5, sexy: 0.5 },
    { sexy: 0.5, porn: 0.5 },
  ])
    assert.equal(decide(scores).exposure, 'EXPLICIT');
});

test('retired settings are absent and cannot be restored', () => {
  for (const key of retiredConfidenceKeys) {
    assert.ok(validateConfigItem(key, '0.9'));
    assert.equal(
      DEFAULT_CONFIGS.some((row) => row.key === key),
      false,
    );
  }
});

test('buttocks alone are suggestive, regardless of primary winner', () => {
  for (const scores of [{ neutral: 0.99 }, { sexy: 0.8 }, { porn: 0.98 }, { hentai: 0.7 }]) {
    for (const detections of [
      { BUTTOCKS_EXPOSED: 0.99 },
      { BUTTOCKS_EXPOSED: 0.8, FEMALE_BREAST_EXPOSED: 0, ANUS_EXPOSED: 0 },
    ]) {
      const result = decide(scores, detections);
      assert.equal(result.exposure, 'SUGGESTIVE');
      assert.equal(result.nsfw, false);
      assert.equal(isBakeEligible(result.exposure, 'PARTIAL'), false);
    }
  }
});

test('exposed nipples and genitals stay NSFW even behind higher scoring non-sensitive labels', () => {
  for (const label of ['nipple', 'NIPPLE_EXPOSED', 'pussy', 'FEMALE_GENITALIA_EXPOSED', 'MALE_GENITALIA_EXPOSED', 'ANUS_EXPOSED']) {
    for (const scores of [{ neutral: 0.99 }, { sexy: 0.8 }, { porn: 0.98 }, { hentai: 0.7 }]) {
      for (const extra of [{}, { BUTTOCKS_EXPOSED: 0.98, FEMALE_BREAST_COVERED: 0.99 }]) {
        const result = decide(scores, { ...extra, [label]: 0.4 });
        assert.equal(result.nsfw, true);
        assert.equal(result.winner, label.toUpperCase());
        assert.equal(isBakeEligible(result.exposure, 'PARTIAL'), true);
      }
    }
  }
});

test('breast exposure alone is suggestive, not NSFW (NudeNet has no nipple class)', () => {
  for (const label of ['FEMALE_BREAST_EXPOSED', 'MALE_BREAST_EXPOSED']) {
    // 只有胸部裸露：穿内衣/比基尼也会命中，单独存在时按擦边处理
    for (const scores of [{ neutral: 0.99 }, { sexy: 0.8 }, { neutral: 0.7, sexy: 0.3 }]) {
      for (const extra of [{}, { BUTTOCKS_EXPOSED: 0.2 }, { FEMALE_BREAST_COVERED: 0.2 }]) {
        const result = decide(scores, { ...extra, [label]: 0.4 });
        assert.equal(result.exposure, 'SUGGESTIVE');
        assert.equal(result.nsfw, false);
        assert.equal(isBakeEligible(result.exposure, 'PARTIAL'), false);
      }
    }
    // 主模型明确裸露时相互印证，保持 NSFW
    for (const scores of [{ porn: 0.98 }, { hentai: 0.7 }]) {
      const result = decide(scores, { [label]: 0.4 });
      assert.equal(result.exposure, 'EXPLICIT');
      assert.equal(result.reason, 'corroborated');
      assert.equal(result.nsfw, true);
    }
  }
});

test('private exposure still participates in cross-checks', () => {
  for (const label of ['FEMALE_GENITALIA_EXPOSED', 'MALE_GENITALIA_EXPOSED', 'ANUS_EXPOSED']) {
    const result = decide({ porn: 0.7 }, { BUTTOCKS_EXPOSED: 0.7, [label]: 0.8 });
    assert.equal(result.exposure, 'EXPLICIT');
    assert.equal(result.nsfw, true);
  }
});

test('same ordering at different scales and ties produce stable results', () => {
  for (const scale of [1, 0.01]) {
    const scores = { porn: 0.94 * scale, sexy: 0.06 * scale };
    const covered = { FEMALE_BREAST_COVERED: 0.6 * scale };
    assert.equal(decide(scores, covered).exposure, 'SUGGESTIVE');
    assert.equal(decide(scores, covered).nsfw, false);
    // 胸部裸露（近似标签）在主模型明确裸露时保留明确裸露
    const breast = decide(scores, { ...covered, FEMALE_BREAST_EXPOSED: 0.7 * scale });
    assert.equal(breast.exposure, 'EXPLICIT');
    assert.equal(breast.reason, 'corroborated');
    assert.equal(
      decide(scores, { ...covered, FEMALE_BREAST_EXPOSED: 0.6 * scale, FEMALE_GENITALIA_EXPOSED: 0.6 * scale }).exposure,
      'EXPLICIT',
    );
  }
});

test('sensitive detections decide conflicts directly and unrelated anatomy does not vote', () => {
  for (const scores of [{ neutral: 0.97 }, { sexy: 0.44 }]) {
    const conflict = decide(scores, { FEMALE_GENITALIA_EXPOSED: 0.01 });
    assert.equal(conflict.exposure, 'EXPLICIT');
    assert.equal(decide(scores, { ANUS_EXPOSED: 0.4 }).exposure, 'EXPLICIT');
    assert.equal(decide(scores, { NIPPLE_EXPOSED: 0.2 }).exposure, 'PARTIAL');
    assert.equal(conflict.nsfw, true);
    assert.equal(
      decide(scores, { BELLY_EXPOSED: 0.99, FACE_FEMALE: 1 }).exposure,
      decide(scores).exposure,
    );
  }
});

test('NudeNet 3.4.2 label set stays within the intended boundary', () => {
  // scripts/nudenet-service.py 实际输出的全部 18 个类别（无乳头类标签）
  const labels = [
    'FEMALE_GENITALIA_COVERED', 'FACE_FEMALE', 'BUTTOCKS_EXPOSED', 'FEMALE_BREAST_EXPOSED',
    'FEMALE_GENITALIA_EXPOSED', 'MALE_BREAST_EXPOSED', 'ANUS_EXPOSED', 'FEET_EXPOSED',
    'BELLY_COVERED', 'FEET_COVERED', 'ARMPITS_COVERED', 'ARMPITS_EXPOSED',
    'FACE_MALE', 'BELLY_EXPOSED', 'MALE_GENITALIA_EXPOSED', 'ANUS_COVERED',
    'FEMALE_BREAST_COVERED', 'BUTTOCKS_COVERED',
  ];

  const ignored = ['FACE_FEMALE', 'FACE_MALE', 'FEET_EXPOSED', 'FEET_COVERED', 'BELLY_COVERED', 'BELLY_EXPOSED', 'ARMPITS_COVERED', 'ARMPITS_EXPOSED'];
  const base = decide({ neutral: 0.7, sexy: 0.2, porn: 0.1 });
  for (const label of ignored) {
    assert.ok(labels.includes(label));
    const result = decide({ neutral: 0.7, sexy: 0.2, porn: 0.1 }, { [label]: 0.99 });
    assert.equal(result.exposure, base.exposure);
    assert.equal(result.reason, 'top');
    assert.equal(result.detector, undefined);
    assert.equal(result.nsfw, false);
  }

  // 四个遮挡标签：即使主模型 porn 也降为擦边，不判 NSFW
  for (const label of ['FEMALE_GENITALIA_COVERED', 'ANUS_COVERED', 'FEMALE_BREAST_COVERED', 'BUTTOCKS_COVERED']) {
    assert.ok(labels.includes(label));
    for (const scores of [{ neutral: 0.9 }, { sexy: 0.8 }, { porn: 0.95 }, { neutral: 0.7, sexy: 0.2, porn: 0.1 }]) {
      const result = decide(scores, { [label]: 0.9 });
      assert.equal(result.nsfw, false);
      assert.notEqual(result.exposure, 'PARTIAL');
      assert.notEqual(result.exposure, 'EXPLICIT');
    }
  }

  // 露臀恒为擦边
  assert.equal(decide({ porn: 0.95 }, { BUTTOCKS_EXPOSED: 0.9 }).exposure, 'SUGGESTIVE');
  assert.equal(decide({ porn: 0.95 }, { BUTTOCKS_EXPOSED: 0.9 }).nsfw, false);

  // 仅胸部裸露：擦边；主模型明确裸露时保持 NSFW
  for (const label of ['FEMALE_BREAST_EXPOSED', 'MALE_BREAST_EXPOSED']) {
    assert.ok(labels.includes(label));
    for (const scores of [{ neutral: 0.9 }, { sexy: 0.8 }]) {
      const result = decide(scores, { [label]: 0.9 });
      assert.equal(result.exposure, 'SUGGESTIVE');
      assert.equal(result.nsfw, false);
    }
    assert.equal(decide({ porn: 0.95 }, { [label]: 0.9 }).nsfw, true);
  }

  // 生殖器 / 肛门裸露：无论主模型如何都判 NSFW
  for (const label of ['FEMALE_GENITALIA_EXPOSED', 'MALE_GENITALIA_EXPOSED', 'ANUS_EXPOSED']) {
    assert.ok(labels.includes(label));
    for (const scores of [{ neutral: 0.95 }, { sexy: 0.8 }, { porn: 0.95 }]) {
      assert.equal(decide(scores, { [label]: 0.9 }).nsfw, true);
    }
  }
});
