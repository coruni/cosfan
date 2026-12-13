/**
 * 网盘分享文案解析。
 *
 * 后台填写下载资源时，运营常常直接粘贴一整段分享文案，例如：
 *   「xxx」链接: https://pan.baidu.com/s/1AbCdEf 提取码: 8k2p
 *   我用夸克网盘分享了「xxx」，点击链接即可保存。链接：https://pan.quark.cn/s/xxxx
 *   https://pan.xunlei.com/s/xxx?pwd=1234
 *
 * 这里只做三件事：
 *   1. 找出文案里的第一个链接（去掉前后其它文本）；
 *   2. 找出提取码 / 访问码 / 密码（含链接里的 ?pwd= 参数）；
 *   3. 按域名识别网盘类型（对应 DOWNLOAD_TYPES 的取值）。
 * 不发起网络请求，纯字符串处理，前后端均可复用。
 */

export interface NetdiskShare {
  /** 识别出的网盘类型；无法识别时为空串 */
  type: string;
  /** 抽出的链接；文案里没有链接时为空串 */
  url: string;
  /** 抽出的提取码；没有时为空串 */
  extractionCode: string;
}

/* ------------------------------------------------------------------ 类型识别 */

/** 域名 → 网盘类型；顺序敏感，特例写在前面 */
const HOST_RULES: Array<{ type: string; test: RegExp }> = [
  { type: 'baidu', test: /(^|\.)(pan\.baidu\.com|yun\.baidu\.com|baidu\.com)$/ },
  { type: 'quark', test: /(^|\.)quark\.cn$/ },
  { type: 'aliyun', test: /(^|\.)(aliyundrive\.com|alipan\.com)$/ },
  { type: 'lanzou', test: /(^|\.)(lanzou[a-z]?\.(com|cn|net)|lanzn\.com|lanzn\.cn)$/ },
  { type: '115', test: /(^|\.)(115\.com|115cdn\.com|anxia\.com)$/ },
  { type: 'xunlei', test: /(^|\.)(xunlei\.com|xunlei\.cn)$/ },
  { type: 'pikpak', test: /(^|\.)(pikpak\.me|pikpak\.com|mypikpak\.com)$/ },
  { type: 'onedrive', test: /(^|\.)(1drv\.ms|1drv\.com|onedrive\.live\.com|sharepoint\.com)$/ },
  { type: 'google', test: /(^|\.)(drive\.google\.com|docs\.google\.com)$/ },
  { type: 'dropbox', test: /(^|\.)(dropbox\.com|db\.tt|dropboxusercontent\.com)$/ },
  { type: 'mega', test: /(^|\.)(mega\.nz|mega\.co\.nz)$/ },
  { type: 'telegram', test: /(^|\.)(t\.me|telegram\.me|telegram\.dog)$/ },
];

/** 从链接里取主机名；无协议时按 https 试一次 */
export function hostOf(url: string): string {
  const value = url.trim();
  if (!value) return '';

  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname
      .toLowerCase()
      .replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** 按域名识别网盘类型；识别不出返回空串（调用方可保留原类型） */
export function detectNetdiskType(input: string): string {
  const host = hostOf(input);
  if (!host) return '';
  return HOST_RULES.find((rule) => rule.test.test(host))?.type ?? '';
}

/* ------------------------------------------------------------------ 链接抽取 */

/** 全角 / 中文标点常紧跟在链接后面，必须从链接里排除 */
const CJK_PUNCT = '“”‘’《》〈〉「」『』【】（）〔〕，。、；：！？…～';

const URL_RE = new RegExp(`https?://[^\\s<>"'\`${CJK_PUNCT}]+`, 'i');

/** 文案里省略了协议（pan.baidu.com/s/xxx）时的兜底：必须带域名后缀和路径 */
const BARE_URL_RE = new RegExp(
  `(?:[a-z0-9-]+\\.)+(?:com|cn|net|me|ms|nz|cc|io|tv|top|link|app|xyz|so|vip|fun|site|club|live|pro)(?::\\d+)?/[^\\s<>"'\`${CJK_PUNCT}]*`,
  'i',
);

/** 去掉链接末尾被顺带吞进来的英文标点 */
function trimTail(url: string): string {
  return url.replace(/[)\]}>.,;:!?]+$/, '');
}

/** 抽第一个链接（没有则返回空串） */
export function extractNetdiskUrl(raw: string): string {
  const text = raw ?? '';
  const withScheme = URL_RE.exec(text)?.[0];
  if (withScheme) return trimTail(withScheme);

  const bare = BARE_URL_RE.exec(text)?.[0];
  if (!bare) return '';

  const candidate = trimTail(bare);
  return detectNetdiskType(candidate) ? `https://${candidate}` : '';
}

/* ------------------------------------------------------------------ 提取码抽取 */

const CODE_LABEL = '提取码|提取碼|访问码|訪問碼|提取密码|访问密码|密码|密碼|pwd|password|passcode';

/** 「提取码: abcd」「密码：1234」 */
const KEYED_CODE_RE = new RegExp(`(?:${CODE_LABEL})\\s*[:：=]?\\s*([a-z0-9]{3,10})`, 'i');

/** 链接自带的 ?pwd=abcd / &password=abcd */
const URL_PARAM_CODE_RE = /[?&](?:pwd|password|passcode)=([a-z0-9]{3,10})/i;

export function extractExtractionCode(raw: string, url = ''): string {
  const text = raw ?? '';
  const keyed = KEYED_CODE_RE.exec(text)?.[1];
  if (keyed) return keyed;
  return URL_PARAM_CODE_RE.exec(url || text)?.[1] ?? '';
}

/* ------------------------------------------------------------------ 组合入口 */

/**
 * 解析一段分享文案。
 *
 * - 文案里没有链接 → 返回 null（调用方保持输入框原样，不要清空用户正在输入的内容）
 * - 链接可识别 → 返回裁剪后的链接、类型与提取码
 */
export function parseNetdiskShare(raw: string): NetdiskShare | null {
  const url = extractNetdiskUrl(raw);
  if (!url) return null;

  return {
    url,
    type: detectNetdiskType(url),
    extractionCode: extractExtractionCode(raw, url),
  };
}
