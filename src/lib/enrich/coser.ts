import { env } from '../env';
import { EnrichError, fetchJson, normalizeName } from './http';

export interface EnrichedCoser {
  /** x = 官方 API；x-mirror = fxtwitter；x-search = 搜索引擎找到的账号 */
  source: 'x' | 'x-mirror' | 'x-search';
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

function decodeEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function handleFromUrl(url: string): string {
  const decoded = decodeEntities(url);
  const match = decoded.match(HANDLE_RE);
  return match && isHandle(match[1]) ? match[1] : '';
}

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

/* ------------------------------------------------------------------ 搜索引擎 */

function searchQuery(name: string): string {
  return `"${name}" (site:x.com OR site:twitter.com)`;
}

function uniqueHandles(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

async function viaBing(query: string): Promise<string[]> {
  const url = new URL('https://api.bing.microsoft.com/v7.0/search');
  url.searchParams.set('q', query);
  url.searchParams.set('count', '10');
  const payload = await fetchJson<{ webPages?: { value?: Array<{ url?: string }> } }>(
    url.toString(),
    { headers: { 'Ocp-Apim-Subscription-Key': env.enrich.bingKey } },
    { source: 'search' },
  );
  return uniqueHandles(
    (payload.webPages?.value ?? []).map((item) => handleFromUrl(item.url ?? '')).filter(Boolean),
  );
}

async function viaGoogle(query: string): Promise<string[]> {
  const url = new URL('https://www.googleapis.com/customsearch/v1');
  url.searchParams.set('key', env.enrich.googleKey);
  url.searchParams.set('cx', env.enrich.googleCseId);
  url.searchParams.set('q', query);
  const payload = await fetchJson<{ items?: Array<{ link?: string }> }>(
    url.toString(),
    {},
    { source: 'search' },
  );
  return uniqueHandles(
    (payload.items ?? []).map((item) => handleFromUrl(item.link ?? '')).filter(Boolean),
  );
}

async function viaBingHtml(query: string): Promise<string[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: 'text/html',
    },
    signal: AbortSignal.timeout(Math.min(env.enrich.timeoutMs, 6000)),
  });
  if (!response.ok) throw new EnrichError(`HTTP ${response.status}`, 'search');
  const html = await response.text();
  // 扫所有 href；可能混入正文里提到的账号，后续会逐个校验，取不到资料就跳过
  const handles: string[] = [];
  for (const match of html.matchAll(/href="([^"]+)"/g)) {
    const handle = handleFromUrl(match[1]);
    if (handle) handles.push(handle);
  }
  return uniqueHandles(handles);
}

async function viaDuckDuckGo(query: string): Promise<string[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36',
      Accept: 'text/html',
    },
    // DDG 在部分网络不可达；给更短的超时，避免拖慢 Bing 的结果
    signal: AbortSignal.timeout(Math.min(env.enrich.timeoutMs, 4000)),
  });
  if (!response.ok) throw new EnrichError(`HTTP ${response.status}`, 'search');
  const html = await response.text();
  const handles: string[] = [];
  for (const match of html.matchAll(/uddg=([^&"']+)/g)) {
    try {
      const handle = handleFromUrl(decodeURIComponent(match[1]));
      if (handle) handles.push(handle);
    } catch {
      /* 忽略无法解码的结果 */
    }
  }
  return uniqueHandles(handles);
}

/** 只有名字时，用多个搜索 provider 并发找候选账号（按配置优先，DDG 兜底） */
async function searchHandles(name: string): Promise<string[]> {
  const query = searchQuery(name);
  const engine = env.enrich.searchEngine;
  const jobs: Array<Promise<string[]>> = [];

  if (engine === 'google' && env.enrich.googleKey && env.enrich.googleCseId) {
    jobs.push(viaGoogle(query));
  }
  if (engine === 'bing' && env.enrich.bingKey) {
    jobs.push(viaBing(query));
  }
  if (engine !== 'duckduckgo') {
    jobs.push(viaBingHtml(query));
  }
  // 不管配置哪个，DDG 都作为兜底（不同网络下可达性差异很大）
  jobs.push(viaDuckDuckGo(query));

  const results = await Promise.allSettled(jobs);
  const candidates: string[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') candidates.push(...result.value);
  }
  return uniqueHandles(candidates).slice(0, 8);
}

function guessHandles(name: string): string[] {
  const compact = name.replace(/\s+/g, '');
  const underscored = name.replace(/\s+/g, '_');
  return uniqueHandles(
    [compact, underscored].filter((value) => /^[A-Za-z0-9_]{1,15}$/.test(value)),
  );
}

/** 搜索候选是否与查询名相关，过滤掉搜索页正文里误命中的账号 */
function relatedTo(profile: EnrichedCoser, query: string): boolean {
  const needle = normalizeName(query).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  const name = normalizeName(profile.name).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  const handle = profile.handle.toLowerCase();
  if (!needle) return false;
  return (
    (name && (name.includes(needle) || needle.includes(name))) ||
    handle.includes(needle) ||
    needle.includes(handle)
  );
}

/**
 * Coser 补全：
 * 1. 输入是 X 链接 / @handle → 直接取资料（官方 API 优先，fxtwitter 兜底）；
 * 2. 输入只是名字 → 先猜 handle，再用搜索引擎找候选，逐个取资料并校验相关性。
 */
export async function enrichCoser(input: string): Promise<EnrichedCoser> {
  const raw = input.trim();
  if (!raw) throw new EnrichError('Coser 名称为空', 'x');

  const direct = extractHandle(raw);
  if (direct) return fetchProfile(direct);

  // 先按名字猜 handle（拉丁名命中率不低，也避免多等一次搜索）
  for (const handle of guessHandles(raw)) {
    try {
      const profile = await fetchProfile(handle);
      if (relatedTo(profile, raw)) return { ...profile, source: 'x-search' };
    } catch {
      /* 猜错就继续 */
    }
  }

  const candidates = await searchHandles(raw);
  if (candidates.length === 0) {
    throw new EnrichError('搜索引擎没有找到对应的 X 账号（可直接粘贴主页链接）', 'search');
  }

  for (const handle of candidates) {
    try {
      const profile = await fetchProfile(handle);
      if (relatedTo(profile, raw)) return { ...profile, source: 'x-search' };
    } catch {
      // 搜索结果里可能混入失效账号 / 正文里提到的其它账号，继续试下一个
    }
  }

  throw new EnrichError('搜索到的 X 账号都与名称不匹配，请粘贴主页链接', 'search');
}
