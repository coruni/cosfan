import { cacheGet, cacheSet } from '../cache';
import { withLease, fingerprint } from '../cache/lease';
import { loadStorageConfig } from './config';
import { storeImage } from './index';

/**
 * 外部图片入库：把 Bangumi / AniList / X 等外部地址的图片下载下来，
 * 走站点的存储策略（本地 uploads/ 或多 S3 轮询），返回站内可访问的 URL。
 *
 * - 失败时保留原始 URL（只告警），不阻断资料保存；
 * - 同一 URL 在共享缓存 1 小时，避免 enrich 后保存时重复下载；
 * - 只接受常见位图格式，拒绝 SVG（防止脚本注入）。
 */

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 12_000;


export interface LocalizeOptions {
  /** 单张图下载超时；enrich 这类「用户正在等按钮」的场景可调短 */
  timeoutMs?: number;
}

/** 同一 URL 并发下载去重（角色头像与背景常是同一张图） */
const inflight = new Map<string, Promise<string>>();

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

async function isInternalUrl(url: string): Promise<boolean> {
  // 相对路径（/uploads/...）本来就是站内地址
  if (url.startsWith('/')) return true;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const cfg = await loadStorageConfig();
  for (const backend of cfg.backends) {
    const base = backend.publicBase.replace(/\/+$/, '');
    if (base && (url === base || url.startsWith(`${base}/`))) return true;

    try {
      const rawEndpoint = backend.endpoint.includes('://')
        ? backend.endpoint
        : `https://${backend.endpoint}`;
      const endpoint = new URL(rawEndpoint);
      // path-style 下的 bucket 路径 / virtual-host 风格都算站内
      if (parsed.host === endpoint.host && parsed.pathname.startsWith(`/${backend.bucket}`)) {
        return true;
      }
      if (parsed.host === `${backend.bucket}.${endpoint.host}`) return true;
    } catch {
      /* 跳过格式异常的后端配置 */
    }
  }
  return false;
}

function extFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const match = pathname.match(/\.(jpe?g|png|webp|avif|gif)$/i);
    if (!match) return '';
    return match[1].toLowerCase().replace('jpeg', 'jpg');
  } catch {
    return '';
  }
}

const PROXY_PREFIX = 'https://wsrv.nl/?url=';

function isTwitterImageHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'twimg.com' || host.endsWith('.twimg.com');
  } catch {
    return false;
  }
}

/**
 * 下载图片；pbs.twimg.com 在部分网络（如国内）会被重置，
 * 直连失败时改走 wsrv.nl 公共图片代理再取一次。
 */
async function downloadImage(url: string, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (compatible; cosfan-image-fetch/1.0)',
    Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8',
  };
  let directError = '';
  try {
    const response = await fetch(url, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) return response;
    directError = `HTTP ${response.status}`;
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    directError = error instanceof Error ? error.message : String(error);
  }

  if (!isTwitterImageHost(url)) {
    throw new Error(directError || '下载失败');
  }

  const proxied = await fetch(`${PROXY_PREFIX}${encodeURIComponent(url)}`, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!proxied.ok) {
    await proxied.body?.cancel().catch(() => {});
    throw new Error(`直连失败（${directError}），代理返回 HTTP ${proxied.status}`);
  }
  return proxied;
}

/**
 * 把外部 URL 下载并写入站点存储；已是站内地址 / 空值 / 下载失败时原样返回。
 */
export async function localizeRemoteImage(
  input: unknown,
  options: LocalizeOptions = {},
): Promise<string> {
  const url = typeof input === 'string' ? input.trim() : '';
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) return url;
  if (await isInternalUrl(url)) return url;

  const key = 'config:remote-image:' + fingerprint(url);
  const cached = await cacheGet<string>(key);
  if (cached) return cached;

  const running = inflight.get(url);
  if (running) return running;

  const task = withLease(key, async (): Promise<string> => {
    const hit = await cacheGet<string>(key);
    if (hit) return hit;
    try {
      const response = await downloadImage(url, options.timeoutMs);

      const contentType = (response.headers.get('content-type') ?? '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (contentType === 'image/svg+xml') throw new Error('不支持 SVG 图片');

      let ext = EXT_BY_MIME[contentType] ?? extFromUrl(response.url || url);
      if (!ext) {
        if (contentType && !contentType.startsWith('image/')) {
          throw new Error(`非图片响应：${contentType}`);
        }
        ext = 'jpg';
      }

      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > MAX_BYTES) throw new Error('图片超过 10MB');

      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0) throw new Error('空图片');
      if (buffer.length > MAX_BYTES) throw new Error('图片超过 10MB');

      const mime =
        contentType.startsWith('image/')
          ? contentType
          : `image/${ext === 'jpg' ? 'jpeg' : ext}`;

      const stored = await storeImage({
        buffer,
        ext,
        mime,
        filename: response.url.split('/').pop()?.split('?')[0] || `remote.${ext}`,
      });
      if (!stored.ok || !stored.url) {
        throw new Error(stored.message || '写入存储失败');
      }

      await cacheSet(key, stored.url, 3600);
      return stored.url;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[storage] 外部图片入库失败，保留原地址 ${url}: ${message}`);
      return url;
    }
  });

  inflight.set(url, task);
  try {
    return await task;
  } finally {
    inflight.delete(url);
  }
}

const IMAGE_KEYS = new Set(['avatar', 'background', 'cover']);

/** 批量处理资料对象里的图片字段（头像/背景/封面） */
export async function localizeProfileImages<T extends object>(profile: T): Promise<T> {
  const entries = await Promise.all(
    Object.entries(profile).map(async ([key, value]) => {
      if (!IMAGE_KEYS.has(key) || typeof value !== 'string') return [key, value] as const;
      return [key, await localizeRemoteImage(value)] as const;
    }),
  );
  return Object.fromEntries(entries) as T;
}
