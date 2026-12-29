import { withLease } from '../cache/lease';
/**
 * 烘焙模糊图（派生图）生成。
 *
 * 背景：成人向图片在「用户未开启 NSFW 查看」时不应直接暴露原图，
 * 而是展示一张打过模糊的派生图（baked = 烘焙产物）。是否生成模糊图由
 * 站点配置 `content_nsfw_blur_min_exposure` 决定阈值：
 *   OFF        —— 不生成
 *   PARTIAL    —— 部分暴露（PARTIAL）及以上生成（默认；SUGGESTIVE 擦边不生成）
 *   EXPLICIT   —— 仅明确裸露（EXPLICIT）生成
 *
 * 产物：用 sharp 对原图做高斯模糊，转 webp 落到 `uploads/baked/<原相对路径>.webp`，
 * 并在 `media_assets` 里登记一条 isBaked=true / bakedFromId=原图 的派生记录。
 * 原图记录保持 isBaked=false，二者通过 bakedFromId 关联。
 *
 * 生成时机有三处：审核 worker（判定完按暴露等级）、后台上传（`ensureBakedIfNeeded`，
 * 只给已判定敏感的图补烘焙，UNREVIEWED 一律跳过）、后台「补齐烘焙图」手动操作。
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { cacheInvalidate } from '../cache';
import { getDb } from '../db/client';
import { getPublicConfig } from '../api/endpoints';
import { storeImage, overwriteImage } from '../storage';
import { EXPOSURE_RANK, type ExposureLevel } from './exposure';
import { loadBlurParams, type BlurParams } from './options';

/** 烘焙阈值取值的合法集合 */
export type BlurThreshold = 'OFF' | 'PARTIAL' | 'EXPLICIT';

/**
 * 合法阈值元组（供后台保存校验与读取共用）。
 * SUGGESTIVE 也接受：它等价于不烘焙擦边（当前最强档），保留是为了兼容旧配置。
 */
export const BLUR_THRESHOLD_VALUES: readonly string[] = ['OFF', 'SUGGESTIVE', 'PARTIAL', 'EXPLICIT'];

/** 读取当前生效的阈值；非法/缺省回落 PARTIAL */
export async function loadBlurThreshold(): Promise<BlurThreshold> {
  try {
    const cfg = await getPublicConfig();
    const raw = String((cfg as Record<string, unknown>).content_nsfw_blur_min_exposure ?? 'PARTIAL')
      .trim()
      .toUpperCase();
    if (raw === 'OFF' || raw === 'PARTIAL' || raw === 'EXPLICIT') return raw;
    // SUGGESTIVE：擦边也烘焙（比默认更狠一档），映射到 PARTIAL 之外的最强语义
    if (raw === 'SUGGESTIVE') return 'PARTIAL';
  } catch {
    /* 配置读取失败按默认处理 */
  }
  return 'PARTIAL';
}

/**
 * 生成烘焙模糊图。
 *
 * 单纯的高斯模糊对大特写图仍能看出轮廓，这里叠加**像素化**：
 * 先把图缩到 1/N 再用 nearest 放大成马赛克，最后叠高斯模糊收边。
 * 两步都做完之后，脸部轮廓、色块边界这些能定位身份的特征基本消失，
 * 只剩色块分布 —— 足以判断是成人内容，但认不出是谁。
 *
 * 强度可在后台调整：content_blur_sigma / content_blur_pixelate / content_blur_quality。
 */
async function renderBlurred(input: Buffer, params: BlurParams): Promise<Buffer> {
  const sharp = (await import('sharp')).default;

  const meta = await sharp(input).metadata().catch(() => ({ width: undefined, height: undefined }));
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;

  // 1) 像素化：缩到 1/N 再用 nearest 放大（马赛克）
  let source = input;
  if (params.pixelate > 1 && width > 0 && height > 0) {
    const smallW = Math.max(1, Math.round(width / params.pixelate));
    const smallH = Math.max(1, Math.round(height / params.pixelate));
    const pixelated = await sharp(input)
      .rotate()
      .resize(smallW, smallH, { fit: 'fill' })
      .toBuffer();
    source = await sharp(pixelated)
      .resize(width, height, { fit: 'fill', kernel: 'nearest' })
      .toBuffer();
  }

  // 2) 高斯模糊收边
  return sharp(source)
    .blur(params.sigma)
    .webp({ quality: params.quality })
    .toBuffer();
}

/**
 * 暴露等级是否已被审核判定（UNREVIEWED = 还没判）。
 * 烘焙生成只认已判定的图：未判定的图既不知道风险、也不该先烤一份可能没人用的模糊图，
 * 等审核 worker 判出等级后再生成。
 */
export function isExposureJudged(exposure: string): boolean {
  return exposure === 'REVIEW' || (exposure !== 'UNREVIEWED' && exposure in EXPOSURE_RANK);
}

/** 某个暴露等级在给定阈值下是否应生成模糊图 */
export function isBakeEligible(exposure: string, threshold: BlurThreshold): boolean {
  if (threshold === 'OFF') return false;
  if (exposure === 'REVIEW') return true;
  if (!(exposure in EXPOSURE_RANK)) return false;
  const rank = EXPOSURE_RANK[exposure as ExposureLevel];
  // UNREVIEWED(-1)：未审核的图在「展示」侧仍按高风险处理（有派生图就用模糊图），
  // 但「生成」侧已改为只烤已判定的图（见 isExposureJudged）。
  if (rank < 0) return true;
  return rank >= EXPOSURE_RANK[threshold];
}

interface BakeResult {
  ok: boolean;
  bakedUrl?: string;
  /** 已存在可用派生图 */
  reused?: boolean;
  message?: string;
}

/** 把 /uploads/... 的 url 解析成磁盘绝对路径（限定在 uploads 内防穿越）；rel 为相对 uploads 根的路径 */
function resolveUploadPath(url: string): { abs: string | null; rel: string | null } {
  if (!url || /^https?:\/\//i.test(url) || url.startsWith('data:')) return { abs: null, rel: null };
  const clean = url.replace(/^\/+/, '');
  const uploadsRoot = path.resolve(process.cwd(), 'uploads');
  const abs = path.resolve(process.cwd(), clean);
  if (!abs.startsWith(uploadsRoot)) return { abs: null, rel: null };
  const rel = path.relative(uploadsRoot, abs).split(path.sep).join('/');
  return { abs, rel };
}

/**
 * 为一组原图 URL 生成（或复用）烘焙模糊图，并登记派生记录。
 * 幂等：若已存在 isBaked=true 且 bakedFromId=该原图的记录，直接复用。
 * 单张失败不影响其他图，返回每个 url 的结果映射。
 */
export async function ensureBakedBatch(
  items: Array<{ url: string; articleId?: number | null }>,
  threshold?: BlurThreshold,
  options?: { force?: boolean },
): Promise<Map<string, BakeResult>> {
  const out = new Map<string, BakeResult>();
  const db = getDb();
  if (!db) return out;
  const thr = threshold ?? (await loadBlurThreshold());
  if (thr === 'OFF') {
    for (const it of items) out.set(it.url, { ok: false, message: '烘焙已关闭' });
    return out;
  }
  const params = await loadBlurParams();

  for (const item of items) {
    try {
      out.set(
        item.url,
        await bakeOne(db, item.url, item.articleId ?? null, params, options?.force === true),
      );
    } catch (error) {
      out.set(item.url, { ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if ([...out.values()].some(result => result.ok && !result.reused)) await cacheInvalidate('article:');
  return out;
}

/** 读取原图字节：支持本地 /uploads/* 与远程 http(s)（S3 / CDN）。 */
async function readOriginal(url: string): Promise<Buffer | null> {
  if (/^https?:\/\//i.test(url)) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) return null;
      return Buffer.from(await response.arrayBuffer());
    } catch {
      return null;
    }
  }
  const { abs } = resolveUploadPath(url);
  if (!abs) return null;
  try {
    return await readFile(abs);
  } catch {
    return null;
  }
}

/** 本地文件要校验存在；远程地址直接视为可用（避免每次烘焙都发 HEAD）。 */
async function bakedExists(url: string): Promise<boolean> {
  if (/^https?:\/\//i.test(url)) return true;
  const { abs } = resolveUploadPath(url);
  if (!abs) return false;
  try {
    return (await stat(abs)).isFile();
  } catch {
    return false;
  }
}

/**
 * 生成/复用单张原图的烘焙图。
 *
 * force = true 时**重做**已有的烘焙图（模糊参数改了要生效就得重做）：
 * 优先原地覆盖已有文件（URL 不变，文章引用不用改），覆盖不了再落到新文件。
 */
async function bakeOne(
  db: NonNullable<ReturnType<typeof getDb>>,
  originalUrl: string,
  articleId: number | null,
  params?: BlurParams,
  force = false,
): Promise<BakeResult> {
  // 1) 找到原图记录
  const original = await db.mediaAsset.findUnique({ where: { url: originalUrl }, select: { id: true } });
  if (!original) return { ok: false, message: '原图未登记' };

  // 2) 已有派生记录 → 复用（本地文件校验存在；远程地址直接复用）；force 时不复用
  const existing = await db.mediaAsset.findFirst({
    where: { bakedFromId: original.id, isBaked: true },
    select: { url: true },
  });
  if (!force && existing && (await bakedExists(existing.url))) {
    return { ok: true, bakedUrl: existing.url, reused: true };
  }

  // 3) 读原图并模糊
  const input = await readOriginal(originalUrl);
  if (!input) return { ok: false, message: '读取原图失败' };

  const blurParams = params ?? (await loadBlurParams());
  const blurred = await renderBlurred(input, blurParams);

  // 4) 保存：force 且已有派生图 → 原地覆盖（URL 不变）；否则新存一份
  let bakedUrl: string;
  if (force && existing?.url) {
    const overwritten = await overwriteImage(existing.url, blurred);
    if (overwritten.ok && overwritten.url) {
      bakedUrl = overwritten.url;
    } else {
      const stored = await storeImage({
        buffer: blurred,
        ext: 'webp',
        mime: 'image/webp',
        filename: bakedFilename(originalUrl),
      });
      if (!stored.ok || !stored.url) {
        return { ok: false, message: stored.message ?? '保存烘焙图失败' };
      }
      bakedUrl = stored.url;
    }
  } else {
    const stored = await storeImage({
      buffer: blurred,
      ext: 'webp',
      mime: 'image/webp',
      filename: bakedFilename(originalUrl),
    });
    if (!stored.ok || !stored.url) {
      return { ok: false, message: stored.message ?? '保存烘焙图失败' };
    }
    bakedUrl = stored.url;
  }

  // 5) 登记/更新派生记录
  const sharp = (await import('sharp')).default;
  const meta = await sharp(input).metadata().catch(() => ({ width: undefined, height: undefined }));
  await db.mediaAsset.upsert({
    where: { url: bakedUrl },
    create: {
      url: bakedUrl,
      role: 'GALLERY',
      mime: 'image/webp',
      size: blurred.length,
      width: meta.width ?? null,
      height: meta.height ?? null,
      isBaked: true,
      bakedFromId: original.id,
      exposure: 'SAFE', // 派生图本身是模糊的，公开可见
      moderationStatus: 'NONE',
      articleId: articleId ? BigInt(articleId) : null,
    },
    update: {
      isBaked: true,
      bakedFromId: original.id,
      mime: 'image/webp',
      size: blurred.length,
    },
  });

  return { ok: true, bakedUrl };
}

/** 烘焙图文件名（去掉原图扩展名） */
function bakedFilename(originalUrl: string): string {
  return (
    `${path.basename(originalUrl.split('?')[0] || 'image').replace(/\.[a-z0-9]+$/i, '') || 'baked'}.webp`
  );
}

/** 上传后烘焙的跳过原因 */
export type BakeSkipReason = 'not-registered' | 'already-baked' | 'threshold-off' | 'unreviewed' | 'below-threshold';

export interface BakeOnDemandResult extends BakeResult {
  skipped?: BakeSkipReason;
}

/**
 * 按需烘焙单张图（后台上传落地后调用）。
 *
 * 只给「已判定敏感」的图生成烘焙图，且库里还没有这张图的派生图时才真正处理：
 * - 原图未登记进媒体库        → 跳过（not-registered）
 * - 本身就是派生图 / 已有可用派生图 → 跳过（already-baked / reused）
 * - 站点烘焙阈值 OFF          → 跳过（threshold-off）
 * - 暴露等级仍是 UNREVIEWED    → 跳过（unreviewed）：等审核判定后再烘焙，
 *                               避免给每张上传图都烤一份没人会用的模糊图
 * - 暴露等级未达阈值          → 跳过（below-threshold）
 *
 * 幂等：已存在的派生图文件还在就直接复用，不会重复跑 sharp。
 */
export async function ensureBakedIfNeeded(
  url: string,
  articleId: number | null = null,
): Promise<BakeOnDemandResult> {
  const db = getDb();
  if (!db) return { ok: false, message: '数据库不可用' };
  if (!url) return { ok: false, message: '缺少图片地址' };

  const asset = await db.mediaAsset.findUnique({
    where: { url },
    select: { id: true, exposure: true, isBaked: true },
  });
  if (!asset) return { ok: false, skipped: 'not-registered', message: '原图未登记' };
  if (asset.isBaked) return { ok: true, skipped: 'already-baked' };

  const threshold = await loadBlurThreshold();
  if (threshold === 'OFF') return { ok: false, skipped: 'threshold-off', message: '烘焙已关闭' };
  // 未审核：暴露等级未知，交回审核流程判定后再生成（审核 worker 判完会直接烘焙）
  if (!isExposureJudged(asset.exposure)) {
    return { ok: false, skipped: 'unreviewed', message: '暴露等级未判定，等审核后再烘焙' };
  }
  if (!isBakeEligible(asset.exposure, threshold)) {
    return { ok: false, skipped: 'below-threshold', message: `暴露等级 ${asset.exposure} 未达 ${threshold}` };
  }

  // bakeOne 内部会先查派生记录（存在且文件可用则复用），再决定是否重新生成
  const result = await bakeOne(db, url, articleId, await loadBlurParams());
  if (result.ok && !result.reused) await cacheInvalidate('article:');
  return result.reused ? { ...result, skipped: 'already-baked' } : result;
}

/** 烘焙队列：同 url 并发调用复用同一任务 */
const bakingTasks = new Map<string, Promise<BakeOnDemandResult>>();
/** 串行链：批量上传时不并行跑 sharp，避免 CPU 打满拖慢整站 */
let bakeChain: Promise<unknown> = Promise.resolve();

/**
 * 把「按需烘焙」排进后台队列并立即返回。
 *
 * 上传接口 await 这个 Promise 会把响应时间拉长（读原图 + 模糊 + 可能再传一次 S3），
 * 所以调用方一般 `void enqueueBake(url)`，让请求先返回；失败只写日志，
 * 后续还有审核流程（worker）与后台「补齐烘焙图」兜底。
 */
export function enqueueBake(url: string, articleId: number | null = null): Promise<BakeOnDemandResult> {
  const running = bakingTasks.get(url);
  if (running) return running;

  const task = bakeChain
    .then(() => withLease('bake:' + url, () => ensureBakedIfNeeded(url, articleId)))
    .catch((error): BakeOnDemandResult => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[media] 上传后烘焙失败', url, message);
      return { ok: false, message };
    });

  bakeChain = task.catch(() => undefined);
  bakingTasks.set(url, task);
  void task.finally(() => {
    if (bakingTasks.get(url) === task) bakingTasks.delete(url);
  });
  return task;
}

/** 当前排队/执行中的烘焙数量（后台重置、测试等待用） */
export function bakeQueueSize(): number {
  return bakingTasks.size;
}

/** 等待队列清空（测试 / 脚本用） */
export async function waitBakeIdle(): Promise<void> {
  await bakeChain;
}

/**
 * 批量查询：给定一批原图 url，返回「原图 url → { 烘焙图 url, 原图暴露等级 }」映射。
 * 仅返回已生成派生图的。详情页据此按当前阈值决定是否替换为模糊图。
 *
 * 烘焙图 url 带上 `?v=<updatedAt>` 版本号：
 * 模糊参数改了之后会「原地覆盖」同一个文件（URL 不变，文章引用不受影响），
 * 但浏览器 / CDN 会拿旧图缓存。加版本号让浏览器强制回源，
 * 否则管理员明明重做了，用户看到的还是旧的那张浅模糊图。
 */
export async function resolveBakedMap(
  urls: string[],
): Promise<Map<string, { bakedUrl?: string; exposure: string }>> {
  const out = new Map<string, { bakedUrl?: string; exposure: string }>();
  const db = getDb();
  const list = urls.filter((u) => typeof u === 'string' && u.trim() !== '');
  if (!db || list.length === 0) return out;
  try {
    const originals = await db.mediaAsset.findMany({
      where: { url: { in: list } },
      select: {
        url: true,
        exposure: true,
        derivatives: {
          where: { isBaked: true },
          orderBy: { updatedAt: 'desc' },
          select: { url: true, updatedAt: true },
          take: 1,
        },
      },
    });
    await Promise.all(originals.map(async (o) => {
      const baked = o.derivatives[0];
      let bakedUrl: string | undefined;
      if (baked && await bakedExists(baked.url)) {
        const separator = baked.url.includes('?') ? '&' : '?';
        bakedUrl = `${baked.url}${separator}v=${baked.updatedAt.getTime()}`;
      }
      out.set(o.url, { bakedUrl, exposure: o.exposure });
    }));
  } catch {
    /* 没有读到图片分级时，调用方沿用现有地址。 */
  }
  return out;
}

export async function bakeCoverageStats(): Promise<{
  threshold: BlurThreshold;
  eligible: number;
  baked: number;
  pending: number;
}> {
  const db = getDb();
  const threshold = await loadBlurThreshold();
  if (!db) return { threshold, eligible: 0, baked: 0, pending: 0 };
  try {
    // eligible = 当前阈值下「应当有模糊图」的原图数量（不含派生图本身）
    const grouped = await db.mediaAsset.groupBy({
      by: ['exposure'],
      where: { isBaked: false },
      _count: { _all: true },
    });
    let eligible = 0;
    for (const g of grouped) {
      // 未判定的图不计入「待烘焙」：生成侧只烤已判定的图，算进去会让待烘焙永远清不到 0
      if (isExposureJudged(g.exposure) && isBakeEligible(g.exposure, threshold)) eligible += g._count._all;
    }
    // 每个派生的 bakedFromId 视为一张已烘焙的原图（去重）
    // 按 bakedFromId 分组计数，不再把全表已烘焙行读进内存做 Set 去重
    const bakedGroups = await db.mediaAsset.groupBy({
      by: ['bakedFromId'],
      where: { isBaked: true, bakedFromId: { not: null } },
      _count: { _all: true },
    });
    const baked = bakedGroups.length;
    const pending = Math.max(eligible - baked, 0);
    return { threshold, eligible, baked, pending };
  } catch {
    return { threshold, eligible: 0, baked: 0, pending: 0 };
  }
}
