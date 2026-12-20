import { env } from '../env';
import { getWeiboSessions, normalizeWeiboCookie, type WeiboChannel, type WeiboSessions } from './weibo-session';
import { EnrichError, fetchJson, normalizeName } from './http';

export interface EnrichedCoser {
  /** x = X 官方 API；x-mirror = fxtwitter；weibo = 微博用户资料 */
  source: 'x' | 'x-mirror' | 'weibo';
  /** X handle 或微博 uid */
  handle: string;
  name: string;
  description: string;
  avatar: string;
  background: string;
  url: string;
}

const HANDLE_RE =
  /(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?:[/?#]|$)/i;
const RESERVED = new Set([
  'i',
  'home',
  'explore',
  'search',
  'intent',
  'share',
  'hashtag',
  'settings',
  'login',
  'signup',
  'tos',
  'privacy',
]);

function isHandle(value: string): boolean {
  return /^[A-Za-z0-9_]{1,15}$/.test(value) && !RESERVED.has(value.toLowerCase());
}

/** 从 X/Twitter 链接或 @handle 里取出账号名；不是链接/句柄时返回空串 */
export function extractHandle(input: string): string {
  const text = input.trim();
  const fromUrl = text.match(HANDLE_RE);
  if (fromUrl && isHandle(fromUrl[1])) return fromUrl[1];

  const fromAt = text.match(/^@([A-Za-z0-9_]{1,15})$/);
  if (fromAt && isHandle(fromAt[1])) return fromAt[1];
  return '';
}

/* ------------------------------------------------------------------ 微博 */

/** 微博用户主页链接 → uid（支持 weibo.com/u/ / weibo.com/{uid} / p/100505 / m.weibo.cn/u/ / profile/） */
const WEIBO_UID_PATTERNS = [
  /(?:https?:\/\/)?(?:www\.|m\.)?weibo\.(?:com|cn)\/u\/(\d+)/i,
  /(?:https?:\/\/)?(?:www\.|m\.)?weibo\.(?:com|cn)\/profile\/(\d+)/i,
  /(?:https?:\/\/)?(?:www\.)?weibo\.com\/p\/100505(\d+)/i,
  /(?:https?:\/\/)?(?:www\.)?weibo\.com\/(\d{5,})(?:[/?#]|$)/i,
];

export function extractWeiboUid(input: string): string {
  const text = input.trim();
  for (const pattern of WEIBO_UID_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[1];
  }
  return '';
}

/** weibo.com/n/{昵称} 是微博的昵称路径，取里面解码后的昵称当名字继续查 */
export function extractWeiboName(input: string): string {
  const match = input.trim().match(/(?:https?:\/\/)?(?:www\.|m\.)?weibo\.(?:com|cn)\/n\/([^/?#]+)/i);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch {
    return match[1].trim();
  }
}

interface WeiboUser {
  id?: number | string;
  idstr?: string;
  screen_name?: string;
  description?: string;
  profile_image_url?: string;
  avatar_hd?: string;
  cover_image_phone?: string;
  cover_image?: string;
}

function weiboHeaders(mobile: boolean, cookie: string): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': mobile
      ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    Referer: mobile ? 'https://m.weibo.cn/' : 'https://weibo.com/',
  };
  if (mobile) {
    headers['MWeibo-Pwa'] = '1';
    headers['X-Requested-With'] = 'XMLHttpRequest';
  }
  headers.Cookie = normalizeWeiboCookie(cookie);
  return headers;
}

function httpsUrl(value: string): string {
  return String(value ?? '')
    .trim()
    .replace(/^http:\/\//i, 'https://');
}

function mapWeiboUser(user: WeiboUser, fallbackUid: string): EnrichedCoser {
  const uid = String(user.idstr || user.id || fallbackUid);
  return {
    source: 'weibo',
    handle: uid,
    name: String(user.screen_name ?? '').trim() || uid,
    description: String(user.description ?? '').trim(),
    avatar: httpsUrl(user.avatar_hd || user.profile_image_url || ''),
    background: httpsUrl(user.cover_image_phone || user.cover_image || ''),
    url: `https://weibo.com/u/${uid}`,
  };
}

/** 微博开放平台 users/show（需要 WEIBO_ACCESS_TOKEN） */
async function fetchWeiboByToken(uid: string): Promise<EnrichedCoser> {
  const url = new URL('https://api.weibo.com/2/users/show.json');
  url.searchParams.set('access_token', env.enrich.weiboToken);
  url.searchParams.set('uid', uid);

  const payload = await fetchJson<WeiboUser & { error_code?: number; error?: string }>(
    url.toString(),
    {},
    { source: 'weibo' },
  );
  if (payload.error_code) {
    throw new EnrichError(`微博开放平台：${payload.error ?? `错误 ${payload.error_code}`}`, 'weibo');
  }
  if (!payload.screen_name) throw new EnrichError('微博开放平台未返回用户资料', 'weibo');
  return mapWeiboUser(payload, uid);
}

export async function readWeiboProfile(uid: string, channel: WeiboChannel, cookie: string): Promise<EnrichedCoser> {
  if (!/^\d{1,20}$/.test(uid)) throw new EnrichError('请输入微博 UID 或带 UID 的主页链接', 'weibo');
  const mobile = channel === 'mobile';
  const url = new URL(mobile ? 'https://m.weibo.cn/api/container/getIndex' : 'https://weibo.com/ajax/profile/info');
  if (mobile) {
    url.searchParams.set('type', 'uid');
    url.searchParams.set('value', uid);
  } else {
    url.searchParams.set('uid', uid);
  }
  const payload = await fetchJson<{ data?: { user?: WeiboUser; userInfo?: WeiboUser } }>(
    url.toString(),
    { headers: weiboHeaders(mobile, cookie), redirect: 'error' },
    { source: 'weibo' },
  );
  const user = mobile ? payload.data?.userInfo : payload.data?.user;
  if (!user?.screen_name) {
    throw new EnrichError('微博未返回资料，请检查该域名的 Cookie 和 UID。', 'weibo');
  }
  return mapWeiboUser(user, uid);
}

async function fetchWeiboProfile(uid: string, sessions: WeiboSessions): Promise<EnrichedCoser> {
  if (env.enrich.weiboToken) {
    try {
      return await fetchWeiboByToken(uid);
    } catch (error) {
      if (!sessions.desktop && !sessions.mobile) throw error;
    }
  }
  let desktopError: unknown;
  if (sessions.desktop) {
    try {
      return await readWeiboProfile(uid, 'desktop', sessions.desktop);
    } catch (error) {
      desktopError = error;
    }
  }
  if (sessions.mobile) return readWeiboProfile(uid, 'mobile', sessions.mobile);
  if (desktopError) throw desktopError;
  throw new EnrichError('请在后台系统设置的「微博连接」中配置 Cookie，或设置 WEIBO_ACCESS_TOKEN。', 'weibo');
}

interface WeiboCandidate {
  uid: string;
  screen_name: string;
}

/** 递归收集微博用户搜索响应里的用户对象（不同卡片结构不一，按特征字段识别） */
function collectWeiboUsers(node: unknown, out: Map<string, WeiboCandidate>, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 8) return;
  if (Array.isArray(node)) {
    for (const item of node) collectWeiboUsers(item, out, depth + 1);
    return;
  }
  const obj = node as Record<string, unknown>;
  const rawUid = obj.idstr ?? obj.id;
  const screenName = obj.screen_name;
  const uid = typeof rawUid === 'string' || typeof rawUid === 'number' ? String(rawUid) : '';
  if (uid && /^\d+$/.test(uid) && typeof screenName === 'string' && screenName.trim()) {
    if (!out.has(uid)) out.set(uid, { uid, screen_name: screenName.trim() });
  }
  for (const value of Object.values(obj)) collectWeiboUsers(value, out, depth + 1);
}

/** 按名字搜微博用户（需要 WEIBO_COOKIE；未配置返回空结果，接口不可用/失败标记 unavailable） */
async function searchWeiboUsers(
  name: string,
  cookie?: string,
): Promise<{ candidates: WeiboCandidate[]; unavailable: boolean }> {
  if (!cookie) return { candidates: [], unavailable: false };
  try {
    const url = new URL('https://m.weibo.cn/api/container/getIndex');
    url.searchParams.set('containerid', `100103type=3&q=${name}`);
    url.searchParams.set('page_type', 'searchall');
    const payload = await fetchJson<{ ok?: number; data?: unknown }>(
      url.toString(),
      { headers: weiboHeaders(true, cookie), redirect: 'error' },
      { source: 'weibo' },
    );
    if (payload.ok !== 1 || !payload.data) return { candidates: [], unavailable: true };
    const users = new Map<string, WeiboCandidate>();
    collectWeiboUsers(payload.data, users);

    const needle = normalizeName(name).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
    const candidates = [...users.values()]
      .filter((item) => relatedToName(item.screen_name, item.uid, name))
      .sort((a, b) => {
        const rank = (candidate: WeiboCandidate) => {
          const value = normalizeName(candidate.screen_name).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
          if (value === needle) return 0;
          if (value.startsWith(needle) || needle.startsWith(value)) return 1;
          return 2;
        };
        return rank(a) - rank(b);
      })
      .slice(0, 8);
    return { candidates, unavailable: false };
  } catch {
    return { candidates: [], unavailable: true };
  }
}

/* ------------------------------------------------------------------ X */

/** 官方 X API（需要 X_BEARER_TOKEN） */
async function fetchOfficial(handle: string): Promise<EnrichedCoser> {
  const url = new URL(
    `https://api.x.com/2/users/by/username/${encodeURIComponent(handle.toLowerCase())}`,
  );
  url.searchParams.set(
    'user.fields',
    'name,description,profile_image_url,profile_banner_url,username',
  );

  const payload = await fetchJson<{
    data?: {
      name?: string;
      username?: string;
      description?: string;
      profile_image_url?: string;
      profile_banner_url?: string;
    };
  }>(
    url.toString(),
    { headers: { Authorization: `Bearer ${env.enrich.xBearerToken}` } },
    { source: 'x' },
  );

  const user = payload.data;
  if (!user) throw new EnrichError('X 未返回用户资料', 'x');
  const avatar = (user.profile_image_url ?? '').replace('_normal', '_400x400');
  return {
    source: 'x',
    handle: user.username || handle,
    name: user.name || handle,
    description: user.description ?? '',
    avatar,
    background: user.profile_banner_url ?? '',
    url: `https://x.com/${user.username || handle}`,
  };
}

/** fxtwitter 公共镜像（无密钥时的回退） */
async function fetchMirror(handle: string): Promise<EnrichedCoser> {
  const payload = await fetchJson<{
    user?: {
      screen_name?: string;
      name?: string;
      description?: string;
      avatar_url?: string;
      banner_url?: string;
      url?: string;
    };
  }>(`https://api.fxtwitter.com/${encodeURIComponent(handle.toLowerCase())}`, {}, { source: 'x-mirror' });

  const user = payload.user;
  if (!user) throw new EnrichError('X 镜像未返回用户资料', 'x-mirror');
  return {
    source: 'x-mirror',
    handle: user.screen_name || handle,
    name: user.name || handle,
    description: user.description ?? '',
    // 镜像返回的是 _normal 缩略图，换成 400x400 更清晰
    avatar: (user.avatar_url ?? '').replace('_normal', '_400x400'),
    background: user.banner_url ?? '',
    url: user.url || `https://x.com/${user.screen_name || handle}`,
  };
}

async function fetchProfile(handle: string): Promise<EnrichedCoser> {
  if (env.enrich.xBearerToken) return fetchOfficial(handle);
  return fetchMirror(handle);
}

function guessHandles(name: string): string[] {
  const compact = name.replace(/\s+/g, '');
  const underscored = name.replace(/\s+/g, '_');
  const out: string[] = [];
  for (const value of [compact, underscored]) {
    if (value && /^[A-Za-z0-9_]{1,15}$/.test(value) && !out.includes(value)) out.push(value);
  }
  return out;
}

/** 名称是否与查询名相关：处理「伊织萌」↔「伊织萌Official」「coser（原神）」这类差异 */
function relatedToName(name: string, handle: string, query: string): boolean {
  const needle = normalizeName(query).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  const value = normalizeName(name).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  const h = handle.toLowerCase();
  if (!needle) return false;
  return (
    (value && (value.includes(needle) || needle.includes(value))) ||
    h.includes(needle) ||
    needle.includes(h)
  );
}

function relatedTo(profile: EnrichedCoser, query: string): boolean {
  return relatedToName(profile.name, profile.handle, query);
}

/**
 * Coser 补全（仅微博 / X 两个来源，不使用搜索引擎）：
 * 1. 输入是微博主页链接 → 直接取微博资料（需要 WEIBO_COOKIE 或 WEIBO_ACCESS_TOKEN）；
 * 2. 输入是 X 链接 / @handle → 直接取 X 资料（官方 API 优先，fxtwitter 兜底）；
 * 3. 输入只是名字 → 先按名字猜 X handle，再用微博用户搜索（配置了 WEIBO_COOKIE 时）找候选账号并校验相关性。
 */
export async function enrichCoser(input: string): Promise<EnrichedCoser> {
  const raw = input.trim();
  if (!raw) throw new EnrichError('Coser 名称为空', 'x');

  const weiboUid = extractWeiboUid(raw);
  if (weiboUid) return fetchWeiboProfile(weiboUid, await getWeiboSessions());

  const direct = extractHandle(raw);
  if (direct) return fetchProfile(direct);

  const name = extractWeiboName(raw) || raw;

  // 拉丁名先按名字猜 X handle（命中率不低，也避免多等一次微博搜索）
  for (const handle of guessHandles(name)) {
    try {
      const profile = await fetchProfile(handle);
      if (relatedTo(profile, name)) return profile;
    } catch {
      /* 猜错就继续 */
    }
  }

  const sessions = await getWeiboSessions();
  const search = await searchWeiboUsers(name, sessions.mobile);
  let lastError: EnrichError | null = null;
  for (const candidate of search.candidates) {
    try {
      const profile = await fetchWeiboProfile(candidate.uid, sessions);
      if (relatedTo(profile, name)) return profile;
    } catch (error) {
      // 配置问题 / Cookie 失效要冒泡出来，别吞成「没找到」
      if (error instanceof EnrichError) lastError = error;
    }
  }

  if (lastError) throw lastError;
  if (!sessions.mobile) {
    throw new EnrichError(
      '没有找到匹配的 X 账号；按名字搜索微博需要移动端 Cookie，也可以直接粘贴 X / 微博主页链接',
      'coser',
    );
  }
  if (search.unavailable) {
    throw new EnrichError(
      '微博用户搜索不可用，请在后台测试移动端 Cookie，或直接粘贴主页链接',
      'coser',
    );
  }
  throw new EnrichError('微博 / X 都没有找到与名称匹配的账号，请粘贴主页链接', 'coser');
}
