/**
 * 审核判定边界自测（不需要真实审核服务 / 数据库）。
 *
 * 用例直接取自 openmoderate 1.1.8 的 /v1/categories 与 /v1/moderate/json 真实响应：
 *   parent=explicit  → nudity / sexual_activity   （算 NSFW）
 *   parent=suggestive→ suggestive                 （擦边，不算 NSFW）
 *   parent=violence  → violence / gore / weapons  （非性相关，不算 NSFW）
 *
 * 覆盖：擦边不计 NSFW、擦边以上计 NSFW、服务阈值优先、partial_nudity 不被抬级、
 * parent 缺失回退、按段精确匹配不误伤、配置解析顺序等。
 *
 * 运行：
 *   DATABASE_URL= node --import ./scripts/ts-loader.mjs scripts/moderation-selftest.mjs
 */
import {
  classifyExposure,
  isNsfwLevel,
  isNsfwViolation,
  parseLabelRules,
  normalizeLabel,
  levelOfViolation,
} from '../src/lib/media/exposure.ts';

let pass=0, fail=0;
const ok=(n,c,d='')=>{ if(c){pass++;console.log('  ✓ '+n);}else{fail++;console.log('  ✗ '+n+(d?' — '+d:''));} };

// ——真实 taxonomy 样本——
const V=(name,parent,confidence,threshold)=>({name,parent,confidence,threshold});

// 1. 纯色图基线（真实响应快照）
const base=[V('nudity','explicit',0.2924,0.5),V('sexual_activity','explicit',0.1365,0.5),V('tobacco','substances',0.1281,0.6),V('hate_symbols','hate',0.0385,0.5),V('suggestive','suggestive',0.0211,0.6),V('gore','violence',0.0044,0.45)];
let cls=classifyExposure(base);
ok('纯色图 → SAFE 且不算 NSFW', cls.exposure==='SAFE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);
ok('低分项全部被门槛忽略', cls.ignored.length===6, `ignored=${cls.ignored.length}`);

// 2. 擦边：suggestive 过阈值 → SUGGESTIVE，不是 NSFW
cls=classifyExposure([V('suggestive','suggestive',0.72,0.6)]);
ok('擦边 0.72 → SUGGESTIVE', cls.exposure==='SUGGESTIVE', `got ${cls.exposure}`);
ok('擦边不算 NSFW', !isNsfwLevel(cls.exposure));
ok('擦边不触发 isNsfwViolation(默认labels)', !isNsfwViolation(V('suggestive','suggestive',0.72,0.6), ['nudity','sexual_activity','sexual_display']));

// 3. 擦边边界值：刚好等于服务阈值 0.6
cls=classifyExposure([V('suggestive','suggestive',0.6,0.6)]);
ok('擦边刚好达阈值 0.6 → SUGGESTIVE(非NSFW)', cls.exposure==='SUGGESTIVE' && !isNsfwLevel(cls.exposure));

// 4. 明确裸露
cls=classifyExposure([V('nudity','explicit',0.88,0.5),V('suggestive','suggestive',0.55,0.6)]);
ok('nudity 0.88 → EXPLICIT', cls.exposure==='EXPLICIT', `got ${cls.exposure}`);
ok('明确裸露算 NSFW', isNsfwLevel(cls.exposure));

// 5. 性行为
cls=classifyExposure([V('sexual_activity','explicit',0.91,0.5)]);
ok('sexual_activity 0.91 → EXPLICIT(NSFW)', cls.exposure==='EXPLICIT' && isNsfwLevel(cls.exposure));

// 6. 擦边+裸露并存取最高
cls=classifyExposure([V('suggestive','suggestive',0.81,0.6),V('nudity','explicit',0.66,0.5)]);
ok('擦边+裸露取最高 → EXPLICIT', cls.exposure==='EXPLICIT');
ok('并存时 score 为最高等级内置信度 0.66', cls.score===0.66, `got ${cls.score}`);

// 7. 非性相关：血腥暴力绝不标 NSFW
cls=classifyExposure([V('gore','violence',0.93,0.45),V('violence','violence',0.8,0.5)]);
ok('血腥暴力 → SAFE 非 NSFW', cls.exposure==='SAFE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);
ok('血腥暴力归入 unrelated', cls.unrelated.includes('gore'));
ok('血腥暴力不触发 isNsfwViolation', !isNsfwViolation(V('gore','violence',0.93,0.45), ['nudity','sexual_activity','sexual_display']));

// 8. 未达服务阈值（0.42 < nudity threshold 0.5）→ 被忽略
cls=classifyExposure([V('nudity','explicit',0.42,0.5)]);
ok('nudity 0.42 未达服务阈值 → SAFE', cls.exposure==='SAFE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);

// 9. 站点门槛不得放宽服务阈值
cls=classifyExposure([V('nudity','explicit',0.42,0.5)], {minConfidence:0.1});
ok('站点门槛调低 0.1 仍被服务阈值 0.5 拦截', cls.exposure==='SAFE', `got ${cls.exposure}`);

// 10. partial_nudity 不被 parent=explicit 抬成 EXPLICIT
const pn=levelOfViolation(V('partial_nudity','explicit',0.8,0.5));
ok('partial_nudity+parent=explicit → PARTIAL(不误判EXPLICIT)', pn==='PARTIAL', `got ${pn}`);
cls=classifyExposure([V('partial_nudity','explicit',0.8,0.5)]);
ok('partial_nudity 属 NSFW(PARTIAL 门槛)', cls.exposure==='PARTIAL' && isNsfwLevel(cls.exposure));

// 11. parent 缺失时回退名称表
ok('parent 缺失 + nudity → EXPLICIT', levelOfViolation(V('nudity',undefined,0.9,0.5))==='EXPLICIT');
ok('parent 缺失 + suggestive → SUGGESTIVE', levelOfViolation(V('suggestive',undefined,0.9,0.5))==='SUGGESTIVE');
ok('parent 缺失 + partial_nudity → PARTIAL', levelOfViolation(V('partial_nudity',undefined,0.9,0.5))==='PARTIAL');

// 12. 段精确匹配：sexual 不误伤 suggestive
ok('nsfwLabels=[sexual] 不误伤 suggestive', !isNsfwViolation(V('suggestive','suggestive',0.9,0.5), ['sexual']));
ok('nsfwLabels=[sexual] 覆盖 sexual_activity', isNsfwViolation(V('sexual_activity','explicit',0.9,0.5), ['sexual']));
ok('nudity 不误伤 partial_nudity（按段但由等级兜底也为NSFW）', isNsfwViolation(V('partial_nudity','explicit',0.9,0.5), ['nudity']));

// 13. 空 labels（服务不产出 nsfw 类别）
ok('空 nsfwLabels 下 nudity 仍按等级判 NSFW', isNsfwViolation(V('nudity','explicit',0.9,0.5), []));

// 14. 归一化
ok('normalizeLabel 处理连字符/空格/大小写', normalizeLabel('Sexual-Activity')==='sexual_activity' && normalizeLabel(' Hate Symbols ')==='hate_symbols');
ok('parseLabelRules 固定输出顺序', (()=>{const r=parseLabelRules('{"EXPLICIT":["nudity"],"SUGGESTIVE":["bikini"],"PARTIAL":["topless"]}'); return r.map(x=>x.level).join(',')==='PARTIAL,SUGGESTIVE,EXPLICIT';})());
ok('parseLabelRules 非法输入回退 null', parseLabelRules('not json')===null && parseLabelRules('[]')===null);

// 15. 擦边与裸露混合中，裸露低于自身阈值时不应升格
cls=classifyExposure([V('suggestive','suggestive',0.8,0.6),V('nudity','explicit',0.4,0.5)]);
ok('擦边0.8(过) + nudity0.4(未过) → SUGGESTIVE 非NSFW', cls.exposure==='SUGGESTIVE' && !isNsfwLevel(cls.exposure), `got ${cls.exposure}`);


// ---------------------------------------------------------------- 后台配置校验
const { validateConfigItem, validateConfigItems } = await import('../src/lib/config/validate.ts');

ok('置信度 0.5 通过', validateConfigItem('content_moderation_min_confidence','0.5')===null);
ok('置信度 1.5 拒绝', /0~1/.test(validateConfigItem('content_moderation_min_confidence','1.5')||''));
ok('置信度 abc 拒绝', validateConfigItem('content_moderation_min_confidence','abc')!==null);
ok('阈值 SUGGESTIVE 通过', validateConfigItem('content_nsfw_blur_min_exposure','SUGGESTIVE')===null);
ok('阈值 BOGUS 拒绝', validateConfigItem('content_nsfw_blur_min_exposure','BOGUS')!==null);
ok('关键字表合法 JSON 通过', validateConfigItem('content_moderation_labels','{"PARTIAL":["topless"],"EXPLICIT":["nudity"]}')===null);
ok('关键字表坏 JSON 拒绝', validateConfigItem('content_moderation_labels','{"PARTIAL":[') !== null);
ok('关键字表非法等级键 EXPLICT 拒绝', /非法等级键/.test(validateConfigItem('content_moderation_labels','{"EXPLICT":["x"]}')||''));
ok('关键字表空词表拒绝', /词表为空/.test(validateConfigItem('content_moderation_labels','{"EXPLICIT":[]}')||''));
ok('nsfw 标签拒绝 suggestive（擦边不计 NSFW）', /suggestive/.test(validateConfigItem('content_moderation_nsfw_labels','nudity,suggestive')||''));
ok('nsfw 标签拒绝非法字符', validateConfigItem('content_moderation_nsfw_labels','nudity,<script>')!==null);
ok('未知键放行', validateConfigItem('site_name','xxx')===null);
ok('批量返回首个非法项', (()=>{const r=validateConfigItems([{key:'site_name',value:'ok'},{key:'content_moderation_min_confidence',value:'9'}]);return r && r.key==='content_moderation_min_confidence';})());

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail?1:0);
