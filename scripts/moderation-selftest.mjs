/**
 * nsfwpy 识别判定边界自测（不需要真实识别服务 / 数据库）。
 *
 * nsfwpy 的 POST /classify 返回五类概率（和约等于 1）：
 *   drawing / hentai / neutral / porn / sexy
 * 内置映射：porn、hentai → EXPLICIT（算 NSFW）；sexy → SUGGESTIVE（擦边，不算 NSFW）；
 * drawing / neutral → 安全（不算 NSFW）。
 *
 * 覆盖：安全/擦边/明确裸露定档、最高分判定、混合取最高、自定义映射表、
 * 额外升格类别、类别快照、归一化、配置校验等。
 *
 * 运行：
 *   DATABASE_URL= node --import ./scripts/ts-loader.mjs scripts/moderation-selftest.mjs
 */
import {
  classifyExposure,
  isNsfwLevel,
  hasNsfwCategory,
  violationSnapshot,
  parseLabelRules,
  normalizeLabel,
  levelOfCategory,
  exposureLabel,
} from '../src/lib/media/exposure.ts';

let pass=0, fail=0;
const ok=(n,c,d='')=>{ if(c){pass++;console.log('  ✓ '+n);}else{fail++;console.log('  ✗ '+n+(d?' — '+d:''));} };
const S=(drawing,hentai,neutral,porn,sexy)=>({drawing,hentai,neutral,porn,sexy});

// 1. 安全图：neutral 为主
let cls=classifyExposure(S(0.35,0.0,0.5,0.01,0.04));
ok('neutral 0.5 → SAFE', cls.exposure==='SAFE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);
ok('安全图保留最高分 0.5 且无敏感命中', cls.score===0.5 && cls.matched.length===0);
ok('drawing / neutral 归入 unrelated（安全类别）', cls.unrelated.includes('neutral') && cls.unrelated.includes('drawing'));

// 2. 擦边：sexy 胜出 → SUGGESTIVE，不算 NSFW
cls=classifyExposure(S(0.02,0.0,0.26,0.0,0.72));
ok('sexy 0.72 → SUGGESTIVE', cls.exposure==='SUGGESTIVE', `got ${cls.exposure}`);
ok('擦边不算 NSFW', !isNsfwLevel(cls.exposure));
ok('擦边 score 取 sexy 概率 0.72', Math.abs(cls.score-0.72)<1e-9, `got ${cls.score}`);

// 3. 明确裸露：porn 胜出 → EXPLICIT
cls=classifyExposure(S(0.0,0.0,0.08,0.92,0.0));
ok('porn 0.92 → EXPLICIT', cls.exposure==='EXPLICIT', `got ${cls.exposure}`);
ok('明确裸露算 NSFW', isNsfwLevel(cls.exposure));

// 4. 动漫色情：hentai 胜出 → EXPLICIT
cls=classifyExposure(S(0.05,0.91,0.04,0.0,0.0));
ok('hentai 0.91 → EXPLICIT(NSFW)', cls.exposure==='EXPLICIT' && isNsfwLevel(cls.exposure), `got ${cls.exposure}`);

// 5. 安全类别占优
cls=classifyExposure(S(0.1,0.0,0.7,0.2,0.0));
ok('porn 0.2 低于 neutral → SAFE', cls.exposure==='SAFE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);
ok('低分类别进入 ignored', cls.ignored.includes('porn'));

// 6. 主模型最高分
cls=classifyExposure(S(0.0,0.0,0.15,0.85,0.0));
ok('porn 刚好 0.85 → EXPLICIT', cls.exposure==='EXPLICIT', `got ${cls.exposure}`);

// 7. 混合：擦边 + 低分裸露 → 只到 SUGGESTIVE
cls=classifyExposure(S(0.0,0.0,0.22,0.06,0.72));
ok('sexy 0.72 + porn 0.06 → SUGGESTIVE 非NSFW', cls.exposure==='SUGGESTIVE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);

// 8. 风险类别占优
cls=classifyExposure(S(0.0,0.0,0.19,0.66,0.15));
ok('sexy 0.15 + porn 0.66 → EXPLICIT', cls.exposure==='EXPLICIT' && Math.abs(cls.score-0.66)<1e-9, `got ${cls.exposure}/${cls.score}`);
cls=classifyExposure({ drawing:0, hentai:0, neutral:0, porn:0.36, sexy:0.62 });
ok('sexy 0.62 + porn 0.36 → SUGGESTIVE', cls.exposure==='SUGGESTIVE', `got ${cls.exposure}`);

// 9. 同档取最高：porn 0.66 + hentai 0.85 → score 0.85
cls=classifyExposure({ drawing:0, hentai:0.85, neutral:0, porn:0.66, sexy:0 });
ok('porn 0.66 + hentai 0.85 → EXPLICIT score 0.85', cls.exposure==='EXPLICIT' && Math.abs(cls.score-0.85)<1e-9, `got ${cls.score}`);

// 10. 不累计敏感概率
cls=classifyExposure(S(0,0.23,0.55,0.22,0));
ok('neutral 最高 → SAFE',cls.exposure==='SAFE');

// 11. 自定义类别映射：把 sexy 提到 PARTIAL → 擦边也计入 NSFW
const custom = parseLabelRules('{"PARTIAL":["sexy"],"EXPLICIT":["porn"]}');
ok('parseLabelRules 输出顺序 PARTIAL → SUGGESTIVE → EXPLICIT', custom && custom.map((r)=>r.level).join(',')==='PARTIAL,EXPLICIT');
cls=classifyExposure({ sexy:0.8, porn:0.1 }, { rules: custom });
ok('自定义 sexy→PARTIAL 后 sexy 0.8 → PARTIAL(NSFW)', cls.exposure==='PARTIAL' && isNsfwLevel(cls.exposure), `got ${cls.exposure}`);
ok('parseLabelRules 非法输入回退 null', parseLabelRules('not json')===null && parseLabelRules('[]')===null && parseLabelRules('{"SAFE":["sexy"]}')===null);

// 12. 额外升格类别 hasNsfwCategory（按段精确匹配）
ok('porn 0.9 命中 labels=[porn,hentai]', hasNsfwCategory({ porn:0.9 }, ['porn','hentai']));
ok('porn 0.2 单独胜出时升格', hasNsfwCategory({ porn:0.2 }, ['porn','hentai']));
ok('sexy 0.9 不命中 labels=[porn,hentai]', !hasNsfwCategory({ sexy:0.9 }, ['porn','hentai']));
ok('labels=[sexual] 不误伤 sexy', !hasNsfwCategory({ sexy:0.9 }, ['sexual']));
ok('空 labels 不升格', !hasNsfwCategory({ porn:0.9 }, []));

// 13. 类别名归一与等级查询
ok('normalizeLabel 处理大小写/空白/连字符', normalizeLabel(' Sexual-Activity ') === 'sexual_activity' && normalizeLabel('PORN') === 'porn');
ok('levelOfCategory: porn → EXPLICIT / sexy → SUGGESTIVE / neutral → null', levelOfCategory('porn')==='EXPLICIT' && levelOfCategory('sexy')==='SUGGESTIVE' && levelOfCategory('neutral')===null);
ok('exposureLabel 中文标签', exposureLabel('EXPLICIT')==='明确裸露' && exposureLabel('SUGGESTIVE')==='擦边');

// 14. 仅保留敏感胜者
const snap=violationSnapshot({ neutral:0.5, drawing:0.1, sexy:0.6, porn:0.2, hentai:0.05 });
ok('violationSnapshot 只留 sexy', snap.length===1 && snap[0].name==='sexy' && Math.abs(snap[0].confidence-0.6)<1e-9, JSON.stringify(snap));
const snap2=violationSnapshot({ sexy:0.5, porn:0.9, hentai:0.7 });
ok('violationSnapshot 只留 porn', snap2.map((v)=>v.name).join(',')==='porn', JSON.stringify(snap2));


// ---------------------------------------------------------------- 后台配置校验
const { validateConfigItem, validateConfigItems } = await import('../src/lib/config/validate.ts');

ok('停用旧置信度配置', validateConfigItem('content_moderation_min_confidence','0.5')!==null);
ok('阈值 SUGGESTIVE 通过', validateConfigItem('content_nsfw_blur_min_exposure','SUGGESTIVE')===null);
ok('阈值 BOGUS 拒绝', validateConfigItem('content_nsfw_blur_min_exposure','BOGUS')!==null);
ok('类别映射表合法 JSON 通过', validateConfigItem('content_moderation_labels','{"EXPLICIT":["porn","hentai"],"SUGGESTIVE":["sexy"]}')===null);
ok('类别映射表坏 JSON 拒绝', validateConfigItem('content_moderation_labels','{"EXPLICIT":[') !== null);
ok('类别映射表非法等级键 EXPLICT 拒绝', /非法等级键/.test(validateConfigItem('content_moderation_labels','{"EXPLICT":["porn"]}')||''));
ok('类别映射表 SAFE 键拒绝', /非法等级键/.test(validateConfigItem('content_moderation_labels','{"SAFE":["porn"]}')||''));
ok('类别映射表空词表拒绝', /类别表为空/.test(validateConfigItem('content_moderation_labels','{"EXPLICIT":[]}')||''));
ok('类别映射表未知 nsfwpy 类别拒绝', /未知 nsfwpy 类别/.test(validateConfigItem('content_moderation_labels','{"EXPLICIT":["nudity"]}')||''));
ok('nsfw 标签 porn,hentai 通过', validateConfigItem('content_moderation_nsfw_labels','porn,hentai')===null);
ok('nsfw 标签拒绝 sexy（擦边不计 NSFW）', /sexy/.test(validateConfigItem('content_moderation_nsfw_labels','porn,sexy')||''));
ok('nsfw 标签拒绝未知类别 nudity', /未知 nsfwpy 类别/.test(validateConfigItem('content_moderation_nsfw_labels','nudity')||''));
ok('nsfw 标签拒绝非法字符', validateConfigItem('content_moderation_nsfw_labels','<script>')!==null);
ok('nsfw 标签拒绝安全类别 neutral', /安全类别/.test(validateConfigItem('content_moderation_nsfw_labels','neutral')||''));
ok('未知键放行', validateConfigItem('site_name','xxx')===null);
ok('批量返回首个非法项', (()=>{const r=validateConfigItems([{key:'site_name',value:'ok'},{key:'content_moderation_min_confidence',value:'9'}]);return r && r.key==='content_moderation_min_confidence';})());

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail?1:0);
