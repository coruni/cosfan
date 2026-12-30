import { withLease } from '../cache/lease';
/**
 * 图片存储：本地 uploads/ 或多 S3 轮询。
 *
 * - storage_mode=local：保持原有行为，写到 uploads/YYYY/MM/。
 * - storage_mode=s3：按配额与轮询游标挑一个未满的 S3 后端上传；
 *   某个后端返回配额/空间不足时标记为“满”（冷却期内跳过），自动换下一个；
 *   全部不可用时按 storage_s3_fallback_local 决定回退本地还是报错。
 *
 * 用量统计存在 configs 表保留键 storage_state_usage（group=storage_state），
 * 不显示在后台设置分组里；使用 Redis 租约和本地互斥锁串行化“选后端 + 预占字节 + 保存”，
 * 上传网络请求本身不持锁。首次使用某个后端时用 ListObjectsV2 校准已有用量。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { THUMB_WIDTHS } from '../media/thumb-url';
import { thumbCachePath } from '../media/thumb-server';
import path from 'node:path';
import { getDb } from '../db/client';
import { loadStorageConfig, type S3BackendConfig, type StorageConfig } from './config';
import { s3DeleteObject, s3ListUsage, s3PutObject, s3PublicUrl } from './s3';

export type { StorageConfig, S3BackendConfig } from './config';

export interface StoreInput {
  buffer: Buffer;
  /** 扩展名（不带点），如 avif / webp / jpg */
  ext: string;
  mime?: string;
  filename?: string;
}

export interface StoreResult {
  ok: boolean;
  url?: string;
  storage: 'local' | 's3';
  backendId?: string;
  /** 原本选的是 S3，因为满了/不可用而回退本地 */
  fallback?: boolean;
  message?: string;
}

interface BackendUsage {
  bytes: number;
  /** 冷却截止时间戳（ms）；0 表示未标记已满 */
  fullUntil: number;
  /** 首次 ListObjectsV2 校准时间戳；0 表示尚未校准 */
  listedAt: number;
}

interface RotationState {
  version: number;
  cursor: number;
  backends: Record<string, BackendUsage>;
}

const STATE_KEY = 'storage_state_usage';
const FULL_COOLDOWN_MS = 10 * 60 * 1000;

let memoryState: RotationState = { version: 1, cursor: 0, backends: {} };
let lock: Promise<void> = Promise.resolve();

async function withLock<T>(task: () => Promise<T>): Promise<T> {
  const previous = lock;
  let release!: () => void;
  lock = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await withLease('storage:rotation', task, true);
  } finally {
    release();
  }
}

function normalizeState(raw: unknown): RotationState {
  const out: RotationState = { version: 1, cursor: 0, backends: {} };
  if (!raw || typeof raw !== 'object') return out;
  const record = raw as Record<string, unknown>;
  out.cursor = Number.isFinite(Number(record.cursor)) ? Math.max(0, Math.floor(Number(record.cursor))) : 0;
  const backends = record.backends;
  if (backends && typeof backends === 'object') {
    for (const [id, value] of Object.entries(backends as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const item = value as Record<string, unknown>;
      out.backends[id] = {
        bytes: Math.max(0, Number(item.bytes) || 0),
        fullUntil: Math.max(0, Number(item.fullUntil) || 0),
        listedAt: Math.max(0, Number(item.listedAt) || 0),
      };
    }
  }
  return out;
}

async function loadState(): Promise<RotationState> {
  const db = getDb();
  if (!db) return memoryState;
  const row = await db.config.findUnique({ where: { key: STATE_KEY }, select: { value: true } });
  // Never overwrite another instance's reservations with stale state after a DB error.
  return normalizeState(row?.value ? JSON.parse(row.value) : null);
}

async function saveState(state: RotationState): Promise<void> {
  const db = getDb();
  if (!db) {
    memoryState = state;
    return;
  }
  try {
    const value = JSON.stringify(state);
    await db.config.upsert({
      where: { key: STATE_KEY },
      create: {
        key: STATE_KEY,
        value,
        group: 'storage_state',
        remark: 'S3 用量与轮询状态（自动维护，勿手改）',
      },
      update: { value },
    });
  } catch (error) {
    console.warn('[storage] 保存用量状态失败', error);
    throw error;
  }
}

/** 清空用量/轮询状态（后台重置或测试用）。 */
export async function resetStorageState(): Promise<void> {
  await withLock(async () => {
    memoryState = { version: 1, cursor: 0, backends: {} };
    const db = getDb();
    if (!db) return;
    try {
      await db.config.deleteMany({ where: { key: STATE_KEY } });
    } catch (error) {
      console.warn('[storage] 重置用量状态失败', error);
    }
  });
}

function sanitizeExt(ext: string): string {
  const cleaned = (ext || '').replace(/^\.+/, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return cleaned || 'bin';
}

function objectKey(backend: S3BackendConfig, ext: string, now: Date): string {
  const name = `${randomBytes(8).toString('hex')}.${ext}`;
  const sub = `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}`;
  return backend.prefix ? `${backend.prefix}/${sub}/${name}` : `${sub}/${name}`;
}

interface Reservation {
  backend: S3BackendConfig;
  key: string;
  reservedBytes: number;
}

async function reserve(
  size: number,
  ext: string,
  now: Date,
  exclude: Set<string>,
  cfg: StorageConfig,
): Promise<Reservation | null> {
  const backends = cfg.backends;
  if (backends.length === 0) return null;

  return withLock(async () => {
    const state = await loadState();
    const start = state.cursor % backends.length;
    const nowMs = Date.now();

    for (let offset = 0; offset < backends.length; offset += 1) {
      const index = (start + offset) % backends.length;
      const backend = backends[index];
      if (exclude.has(backend.id)) continue;

      const usage = (state.backends[backend.id] ??= { bytes: 0, fullUntil: 0, listedAt: 0 });
      if (usage.fullUntil > nowMs) continue;

      if (backend.quotaBytes > 0 && usage.listedAt === 0) {
        const listed = await s3ListUsage(backend);
        usage.listedAt = nowMs;
        if (listed.ok) {
          usage.bytes = Math.max(usage.bytes, listed.bytes);
        } else {
          console.warn(
            `[storage] 无法统计 ${backend.id} 已有用量（${listed.message ?? '未知错误'}），按已记录用量继续`,
          );
        }
      }

      if (backend.quotaBytes > 0 && usage.bytes + size > backend.quotaBytes) {
        continue;
      }

      usage.bytes += size;
      state.cursor = (index + 1) % backends.length;
      await saveState(state);
      return {
        backend,
        key: objectKey(backend, ext, now),
        reservedBytes: size,
      };
    }

    await saveState(state);
    return null;
  });
}

async function refund(backendId: string, bytes: number, markFull: boolean): Promise<void> {
  await withLock(async () => {
    const state = await loadState();
    const usage = (state.backends[backendId] ??= { bytes: 0, fullUntil: 0, listedAt: 0 });
    usage.bytes = Math.max(0, usage.bytes - Math.max(0, bytes));
    if (markFull) usage.fullUntil = Date.now() + FULL_COOLDOWN_MS;
    await saveState(state);
  });
}

async function storeLocal(buffer: Buffer, ext: string, now: Date): Promise<StoreResult> {
  try {
    const dir = path.join(
      process.cwd(),
      'uploads',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
    );
    await mkdir(dir, { recursive: true });
    const name = `${randomBytes(8).toString('hex')}.${sanitizeExt(ext)}`;
    await writeFile(path.join(dir, name), buffer);
    const month = String(now.getMonth() + 1).padStart(2, '0');
    return { ok: true, url: `/uploads/${now.getFullYear()}/${month}/${name}`, storage: 'local' };
  } catch (error) {
    return {
      ok: false,
      storage: 'local',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 原地覆盖一张已存在的图片。
 *
 * 用于「重新烘焙」：模糊参数改了要生效，但**不能换 URL** —— 文章里已经引用了
 * 原来的烘焙图地址，换名会让历史引用全部失效。所以优先覆盖同一个文件；
 * 覆盖不了（S3 / 远程地址）时退回新建一份，由调用方更新记录里的 url。
 */
export async function overwriteImage(url: string, buffer: Buffer): Promise<StoreResult> {
  // 只处理本地 /uploads/* —— 远程地址不做覆盖（无法保证幂等，也可能有 CDN 缓存）
  if (!url || /^https?:\/\//i.test(url) || url.startsWith('data:')) {
    return { ok: false, storage: 'local', message: '远程地址不支持原地覆盖' };
  }
  const uploadsRoot = path.resolve(process.cwd(), 'uploads');
  const abs = path.resolve(process.cwd(), url.replace(/^\/+/, ''));
  if (!abs.startsWith(uploadsRoot)) {
    return { ok: false, storage: 'local', message: '路径不在 uploads 内' };
  }
  try {
    await writeFile(abs, buffer);
    return { ok: true, url, storage: 'local' };
  } catch (error) {
    return {
      ok: false,
      storage: 'local',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 写入一张图片：按站点存储设置决定本地或多 S3。 */
export async function storeImage(input: StoreInput): Promise<StoreResult> {
  const cfg = await loadStorageConfig();
  return storeImageWithConfig(input, cfg);
}

/** 与 storeImage 相同，但直接使用传入配置（测试与特殊调用方用）。 */
export async function storeImageWithConfig(
  input: StoreInput,
  cfg: StorageConfig,
): Promise<StoreResult> {
  const ext = sanitizeExt(input.ext);
  const now = new Date();

  if (cfg.mode !== 's3' || cfg.backends.length === 0) {
    return storeLocal(input.buffer, ext, now);
  }

  const tried = new Set<string>();
  let lastError = '';
  const maxAttempts = cfg.backends.length;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let reservation: Reservation | null;
    try {
      reservation = await reserve(input.buffer.length, ext, now, tried, cfg);
    } catch {
      lastError = '暂时无法预占 S3 存储用量';
      break;
    }
    if (!reservation) break;
    tried.add(reservation.backend.id);

    const result = await s3PutObject(
      reservation.backend,
      reservation.key,
      input.buffer,
      input.mime || 'application/octet-stream',
    );
    if (result.ok) {
      return {
        ok: true,
        url: s3PublicUrl(reservation.backend, reservation.key),
        storage: 's3',
        backendId: reservation.backend.id,
      };
    }

    lastError = result.message || 'S3 上传失败';
    console.warn(`[storage] S3 ${reservation.backend.id} 上传失败: ${lastError}`);
    try {
      await refund(reservation.backend.id, reservation.reservedBytes, Boolean(result.full));
    } catch {
      console.warn('[storage] 无法退回 S3 预占用量', reservation.backend.id);
      break;
    }
  }

  if (!cfg.fallbackLocal) {
    return {
      ok: false,
      storage: 's3',
      message: lastError || '所有 S3 存储均已满或不可用',
    };
  }

  const local = await storeLocal(input.buffer, ext, now);
  if (!local.ok) return local;
  return {
    ...local,
    fallback: true,
    message: lastError ? `S3 不可用，已回退本地：${lastError}` : '所有 S3 存储均已满，已回退本地',
  };
}

/** 读取当前用量状态的只读快照（后台/测试展示用）。 */
export async function storageUsageSnapshot(): Promise<RotationState> {
  return structuredClone(await loadState());
}

async function removeLocalFile(file: string) {
  try {
    // Refuse symlinks and junctions, including those in parent directories.
    if (path.relative(file, await realpath(file)) !== '') throw new Error('Unexpected upload path');
    await unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** Only delete keys in our upload namespace, and only after the DB commit. */
export async function removeStoredImages(images: { url: string; size: number | null }[]) {
  let failed = 0;
  let config: Promise<StorageConfig> | undefined;
  const remove = async ({ url, size }: typeof images[number]) => {
    const local = /^\/uploads\/(\d{4}\/\d{2}\/[\w-]+\.[a-zA-Z0-9]+)$/.exec(url);
    if (local) {
      const rel = local[1];
      await removeLocalFile(path.resolve('uploads', rel));
      await Promise.all(THUMB_WIDTHS.flatMap(width => [removeLocalFile(thumbCachePath(rel, width)),removeLocalFile(thumbCachePath(rel,width,"avif"))]));
      return;
    }
    const suffix = /\/(\d{4}\/\d{2}\/[a-f0-9]{16}\.[a-z0-9]+)$/.exec(url);
    if (!suffix || !/^https?:\/\//i.test(url)) return;
    const { backends } = await (config ??= loadStorageConfig(true));
    const matches = backends.flatMap(backend => {
      const key = backend.prefix ? backend.prefix + '/' + suffix[1] : suffix[1];
      return s3PublicUrl(backend, key) === url ? [{ backend, key }] : [];
    });
    if (matches.length !== 1) return;
    const [{ backend, key }] = matches;
    await s3DeleteObject(backend, key);
    if (size) await refund(backend.id, size, false);
  };
  for (let i = 0; i < images.length; i += 6) {
    await Promise.all(images.slice(i, i + 6).map(image =>
      remove(image).catch(error => {
        failed++;
        console.warn('[media] 删除存储文件失败', image.url, error);
      }),
    ));
  }
  return failed;
}
