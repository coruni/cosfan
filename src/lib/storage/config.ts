import { privateGet, privateSet } from '../cache/private';
import { cacheDel } from '../cache';
/**
 * 图片上传存储配置。
 *
 * 与 payment 一样，不能走 getPublicConfig：
 * S3 的 access key / secret key 只应该留在服务端，且 siteConfigSchema
 * 并不白名单这些键。这里按具体的 storage_* 键直查 configs 表，使用加密共享
 * 短缓存；后台保存后由路由清理 config: 前缀 立即失效。
 */
import { getDb } from '../db/client';

export type StorageMode = 'local' | 's3';

export interface S3BackendConfig {
  /** 稳定标识，用量统计与轮询游标都用它 */
  id: string;
  name: string;
  /** 例如 https://s3.us-east-1.amazonaws.com 或 https://minio.example.com */
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  sessionToken: string;
  /** 公开访问前缀，例如 https://cdn.example.com；留空则按 endpoint/bucket 推导 */
  publicBase: string;
  /** 配额字节数；0 表示不限制 */
  quotaBytes: number;
  /** 对象键前缀，默认 uploads */
  prefix: string;
  /** S3 兼容服务通常用 path-style；AWS 可设 false 用 virtual-host */
  forcePathStyle: boolean;
  /** 可选：PUT 时附加 x-amz-acl（public-read 等）；很多服务不接受，默认不发 */
  acl: string;
  timeoutMs: number;
}

export interface StorageConfig {
  mode: StorageMode;
  /** 所有 S3 已满或不可用时是否回退本地 uploads/ */
  fallbackLocal: boolean;
  backends: S3BackendConfig[];
}


export const EMPTY_STORAGE_CONFIG: StorageConfig = {
  mode: 'local',
  fallbackLocal: true,
  backends: [],
};

function asString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

function asBool(record: Record<string, unknown>, fallback: boolean, ...keys: string[]): boolean {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string') {
      const text = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(text)) return true;
      if (['false', '0', 'no', 'off'].includes(text)) return false;
    }
  }
  return fallback;
}

function asNumber(record: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    const num = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return 0;
}

/** 把后台填写的 JSON 数组解析成后端列表；坏条目跳过并打一条警告。 */
export function parseBackends(raw: string): S3BackendConfig[] {
  const text = (raw || '').trim();
  if (!text) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    console.warn('[storage] storage_s3_backends 不是合法 JSON', error);
    return [];
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).backends)
      ? ((parsed as Record<string, unknown>).backends as unknown[])
      : [];
  if (list.length === 0) return [];

  const backends: S3BackendConfig[] = [];
  const usedIds = new Set<string>();

  list.forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const record = item as Record<string, unknown>;

    const endpointRaw = asString(record, 'endpoint', 'endPoint', 'url');
    const bucket = asString(record, 'bucket', 'bucket_name', 'bucketName');
    const accessKey = asString(record, 'access_key', 'accessKey', 'ak');
    const secretKey = asString(record, 'secret_key', 'secretKey', 'sk');
    if (!endpointRaw || !bucket || !accessKey || !secretKey) {
      console.warn(`[storage] 跳过第 ${index + 1} 个 S3 后端：endpoint/bucket/access_key/secret_key 不完整`);
      return;
    }

    const endpoint = endpointRaw.replace(/\/+$/, '');
    let id = asString(record, 'id', 'name') || `s3-${index + 1}`;
    if (usedIds.has(id)) id = `${id}-${index + 1}`;
    usedIds.add(id);

    const quotaMb = asNumber(record, 'quota_mb', 'quotaMb');
    const quotaGb = asNumber(record, 'quota_gb', 'quotaGb');
    const quotaBytes =
      asNumber(record, 'quota_bytes', 'quotaBytes', 'quota') ||
      (quotaMb > 0 ? Math.floor(quotaMb * 1024 * 1024) : 0) ||
      (quotaGb > 0 ? Math.floor(quotaGb * 1024 * 1024 * 1024) : 0);

    backends.push({
      id,
      name: asString(record, 'name', 'label') || id,
      endpoint,
      region: asString(record, 'region') || 'us-east-1',
      bucket,
      accessKey,
      secretKey,
      sessionToken: asString(record, 'session_token', 'sessionToken'),
      publicBase: asString(record, 'public_base', 'publicBase', 'public_url', 'publicUrl').replace(/\/+$/, ''),
      quotaBytes,
      prefix: (asString(record, 'prefix', 'path_prefix', 'pathPrefix') || 'uploads').replace(/^\/+|\/+$/g, ''),
      forcePathStyle: asBool(record, true, 'force_path_style', 'forcePathStyle', 'path_style', 'pathStyle'),
      acl: asString(record, 'acl'),
      timeoutMs: Math.max(3000, asNumber(record, 'timeout_ms', 'timeoutMs') || 30_000),
    });
  });

  return backends;
}

function parseConfig(map: Map<string, string>): StorageConfig {
  const modeRaw = (map.get('storage_mode') ?? '').trim().toLowerCase();
  const fallbackRaw = (map.get('storage_s3_fallback_local') ?? '').trim().toLowerCase();
  return {
    mode: modeRaw === 's3' ? 's3' : 'local',
    fallbackLocal: !['false', '0', 'no', 'off'].includes(fallbackRaw),
    backends: parseBackends(map.get('storage_s3_backends') ?? ''),
  };
}

/** 读取存储配置（加密共享 30s 缓存）。 */
export async function loadStorageConfig(force = false): Promise<StorageConfig> {
  const hit = force ? null : await privateGet<StorageConfig>('config:private:storage');
  if (hit !== null) return hit;

  const db = getDb();
  if (!db) return EMPTY_STORAGE_CONFIG;

  let rows: Array<{ key: string; value: string | null }> = [];
  try {
    rows = await db.config.findMany({
      where: { key: { in: ['storage_mode', 'storage_s3_backends', 'storage_s3_fallback_local'] } },
      select: { key: true, value: true },
    });
  } catch {
    return EMPTY_STORAGE_CONFIG;
  }

  const map = new Map<string, string>();
  for (const row of rows) map.set(row.key, row.value ?? '');

  const value = parseConfig(map);
  await privateSet('config:private:storage', value);
  return value;
}

/** 后台保存存储配置后调用。 */
export function invalidateStorageConfig() {
  return cacheDel('config:private:storage');
}
