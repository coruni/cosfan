/**
 * 审核 worker：后台异步消费队列，把文章图片推给 nsfwpy（POST /classify）识别。
 *
 * 设计要点：
 * - 与发布请求完全解耦：发布只在 DB 里落一条任务就返回，worker 另起定时器慢慢跑。
 * - 单实例内串行处理（一个任务跑完再取下一个），避免同一进程里并发打爆识别服务。
 * - 领取任务用 `updateMany where status=PENDING` 做乐观锁（多进程部署也不重复消费）。
 * - 失败按指数退避重试，超过上限置 FAILED，绝不无限重试。
 * - 综合主模型和部位检测分级。部分暴露和明确裸露均标记为 NSFW。
 * - 单篇图片超过 `NSFWPY_MAX_IMAGES`（每批上限）时不截断丢弃：进度存在
 *   `moderation_jobs.result`，任务放回 PENDING 分批续跑，直到所有图片都审完。
 * - 图集图片或审核策略在续跑间隙变化时丢弃旧进度，按最新内容从头审。
 * - 超过 STALE_RUNNING_MS 没有进展的 RUNNING 任务（worker 崩溃/进程重启遗留）会被回收为 PENDING。
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { POLICY_VERSION, storedExposure } from '../media/exposure';
import { createHash } from 'node:crypto';
import { getDb } from '../db/client';
import { env } from '../env';
import { articleIndexabilitySelect, isPublicArticle } from '../article-visibility';
import { submitIndexNowArticle } from '../indexnow';
import {
  detectAnatomy,
  isModerationConfigured,
  moderateImageBase64,
  type ModerationViolation,
} from './client';
import { cacheInvalidate } from '../cache';
import { autoFillCoserImages } from '../db/coser-images';
import {
  applyModerationToMedia,
  isNsfwLevel,
  isBakeEligible,
  ensureBakedBatch,
  loadBlurThreshold,
  violationSnapshot,
  type ExposureLevel,
} from '../media';
import { loadModerationOptions, loadNsfwLabels } from '../media/options';

const MAX_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 5_000;
/** RUNNING 任务超过该时长没有任何进展（updatedAt 未变）视为 worker 已中断，回收为 PENDING */
const STALE_RUNNING_MS = 5 * 60_000;

let started = false;
let ticking = false;
let timer: NodeJS.Timeout | null = null;

interface JobResultImage {
  url: string;
  ok: boolean;
  /** 是否未命中 NSFW（诊断用） */
  isSafe: boolean;
  /** 识别得到的暴露等级（仅 ok=true 时有值） */
  exposure?: ExposureLevel;
  /** 该等级内最高类别概率 */
  score?: number;
  winner?: string;
  scores?: Record<string, number>;
  detections?: Record<string, number>;
  /** 主模型胜出的敏感类别快照 */
  violations: ModerationViolation[];
  error?: string;
}

/** 分批审核进度快照：任务 RUNNING / 续跑 PENDING 期间存放在 moderation_jobs.result */
interface JobProgress {
  __progress: 1;
  snapshotKey: string;
  cursor: number;
  images: JobResultImage[];
}

function savedDecision(snapshot: string | null): { winner?: string; nsfw?: boolean } {
  if (!snapshot) return {};
  try {
    const decision = JSON.parse(snapshot)?.decision;
    return {
      winner: typeof decision?.winner === 'string' ? decision.winner : undefined,
      nsfw: decision?.nsfw === true,
    };
  } catch {
    return {};
  }
}

/** 把 URL 读成 base64；支持本地 /uploads/*、绝对 http(s)、data: 三种来源 */
async function urlToBase64(url: string): Promise<string | null> {
  try {
    if (url.startsWith('data:')) {
      const comma = url.indexOf(',');
      return comma >= 0 ? url.slice(comma + 1) : null;
    }
    if (/^https?:\/\//i.test(url)) {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.toString('base64');
    }
    // 本地静态资源：/uploads/2026/12/xxx.png → <cwd>/uploads/...
    const clean = url.replace(/^\/+/, '');
    const filePath = path.resolve(process.cwd(), clean);
    const uploadsRoot = path.resolve(process.cwd(), 'uploads');
    // 防目录穿越：只允许读 uploads 下的文件
    if (!filePath.startsWith(uploadsRoot)) return null;
    const buf = await readFile(filePath);
    return buf.toString('base64');
  } catch {
    return null;
  }
}

/** 待审图片集合：封面 + 图集（去重，不再截断；分批由调用方控制） */
export function articleModerationUrls(article: {
  cover: string | null;
  images: Array<{ url: string }>;
}): string[] {
  const urls: string[] = [];
  if (article.cover) urls.push(article.cover);
  for (const img of article.images) if (img.url) urls.push(img.url);
  return [...new Set(urls)];
}

function parseProgress(result: string | null): JobProgress | null {
  if (!result) return null;
  try {
    const obj = JSON.parse(result) as Partial<JobProgress> | null;
    if (!obj || obj.__progress !== 1) return null;
    if (
      typeof obj.snapshotKey !== 'string' ||
      !Number.isInteger(obj.cursor) ||
      !Array.isArray(obj.images)
    ) {
      return null;
    }
    return {
      __progress: 1,
      snapshotKey: obj.snapshotKey,
      cursor: Math.max(0, obj.cursor as number),
      images: obj.images as JobResultImage[],
    };
  } catch {
    return null;
  }
}

/** 持久化进度快照（只在任务仍由本进程持有 RUNNING 时写入；同时刷新 updatedAt 防被回收） */
async function saveProgress(jobId: bigint, progress: JobProgress): Promise<void> {
  const db = getDb();
  if (!db) return;
  try {
    await db.moderationJob.updateMany({
      where: { id: jobId, status: 'RUNNING' },
      data: { result: JSON.stringify(progress) },
    });
  } catch (error) {
    console.warn(`[moderation] 任务 ${jobId} 保存审核进度失败`, error);
  }
}

/** 汇总当前封面与图集的结果，整篇只更新一次。 */
async function finishJob(
  jobId: bigint,
  articleId: bigint,
  expectedUrls: string[],
  progress: JobProgress,
): Promise<void> {
  const db = getDb();
  if (!db) return;

  const { visibilityChanged, coserId } = await db.$transaction(async (tx) => {
    // 与文章编辑及人工标记串行，使用提交时的图片集合与锁定状态。
    await tx.$queryRaw`SELECT id FROM articles WHERE id = ${articleId} FOR UPDATE`;
    const article = await tx.article.findUniqueOrThrow({
      where: { id: articleId },
      select: {
        ...articleIndexabilitySelect,
        coserId: true, cover: true, nsfwManual: true, updatedAt: true,
        images: { select: { url: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] },
      },
    });
    const currentUrls = articleModerationUrls(article);
    if (JSON.stringify(currentUrls) !== JSON.stringify(expectedUrls)) {
      throw new Error('审核期间文章图片已变更，需要重新审核');
    }

    const locked = await tx.mediaAsset.findMany({
      where: { url: { in: currentUrls }, moderationStatus: 'MANUAL' },
      select: { url: true, exposure: true },
    });
    const overrides = new Map(locked.map(item => [item.url, storedExposure(item.exposure)]));
    const images = progress.images.map(image => {
      const exposure = overrides.get(image.url);
      if (!exposure && image.winner === 'MANUAL') {
        return { ...image, ok: false, isSafe: false, error: '图片已解除人工锁定，需要重新审核' };
      }
      if (!exposure) return image;
      return { ...image, ok: true, isSafe: !isNsfwLevel(exposure), exposure, winner: 'MANUAL', score: undefined, error: undefined };
    });
    const complete = expectedUrls.length === 0 || (
      images.length === expectedUrls.length && images.every((image, index) => image.ok && image.url === expectedUrls[index])
    );
    const nsfw = images.some(image => image.ok && !image.isSafe);
    const safe = complete && !nsfw;
    const prior = await tx.moderationJob.findFirst({
      where: { articleId, status: 'DONE' },
      orderBy: { id: 'desc' },
      select: { id: true, result: true },
    });
    let autoMarkedAt: string | null = null;
    try {
      const previous = JSON.parse(prior?.result ?? 'null');
      if (!article.nsfwManual && article.isNsfw && previous?.autoMarkedAt === article.updatedAt.toISOString()) {
        autoMarkedAt = previous.autoMarkedAt;
      }
    } catch {
      /* 历史任务可能没有来源标记。 */
    }
    const mark = nsfw && !article.isNsfw;
    const clear = Boolean(autoMarkedAt && safe && expectedUrls.length > 0);
    const updateNsfw = complete && !article.nsfwManual && (!prior || prior.id < jobId) && (mark || clear);
    if (updateNsfw) {
      const updated = await tx.article.update({
        where: { id: articleId },
        data: { isNsfw: mark },
        select: { updatedAt: true },
      });
      autoMarkedAt = mark ? updated.updatedAt.toISOString() : null;
    }
    const now = new Date();
    await tx.moderationJob.update({
      where: { id: jobId, status: 'RUNNING' },
      data: {
        status: complete ? 'DONE' : 'FAILED',
        result: JSON.stringify({
          policyVersion: POLICY_VERSION, images, imageCount: expectedUrls.length,
          nsfw, safe, at: now.toISOString(), autoMarkedAt,
        }),
        error: complete ? null : '有图片未能完成审核，文章标记已保留',
        finishedAt: now,
      },
    });
    return {
      visibilityChanged: updateNsfw && (isPublicArticle(article) !== isPublicArticle({ ...article, isNsfw: mark })),
      coserId: article.status === 'PUBLISHED' && images.some(image => image.ok && image.isSafe)
        ? article.coserId : null,
    };
  });
  await autoFillCoserImages(db, coserId);
  await cacheInvalidate('article:');
  if (visibilityChanged) void submitIndexNowArticle(articleId);
}

/** 处理单个任务的一批（超过每批上限时把任务放回队列继续下一批） */
async function runJob(jobId: bigint): Promise<void> {
  const db = getDb();
  if (!db) return;

  // 乐观锁领取：只有仍处于 PENDING 的才由本进程接管
  const claimed = await db.moderationJob.updateMany({
    where: { id: jobId, status: 'PENDING' },
    data: { status: 'RUNNING', attempts: { increment: 1 } },
  });
  if (claimed.count === 0) return;

  const job = await db.moderationJob.findUnique({ where: { id: jobId } });
  if (!job) return;

  try {
    const article = await db.article.findUnique({
      where: { id: job.articleId },
      select: {
        id: true,
        title: true,
        cover: true,
        images: { select: { url: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!article) throw new Error('文章不存在');

    const uniqueUrls = articleModerationUrls(article);
    const blurThreshold = await loadBlurThreshold();
    const moderationOptions = await loadModerationOptions();
    const nsfwLabels = await loadNsfwLabels(env.moderation.nsfwLabels);
    // 按实际图片和审核策略决定是否续跑。
    const snapshotKey = createHash('sha256')
      .update(
        JSON.stringify([
          POLICY_VERSION,
          ...(job.kind === 'ARTICLE_RETRY' ? [job.kind] : []),
          uniqueUrls,
          moderationOptions,
          nsfwLabels,
          blurThreshold,
          !!env.moderation.detectorUrl,
        ]),
      )
      .digest('hex');
    // 每批上限：超出部分不截断，续跑下一批（见下方 PENDING 回队）
    const batchSize = Math.max(1, env.moderation.maxImages);

    // 续跑判定：进度里的文章快照与新快照一致才续跑，否则丢弃旧进度从头审
    const saved = parseProgress(job.result);
    const progress: JobProgress =
      saved && saved.snapshotKey === snapshotKey
        ? saved
        : { __progress: 1, snapshotKey, cursor: 0, images: [] };

    if (uniqueUrls.length === 0) {
      // 没有图片：纯文字文章，跳过图片识别（nsfwpy 是图片识别服务）
      progress.images = [
        { url: '', ok: true, isSafe: true, exposure: 'SAFE', score: 0, violations: [] },
      ];
      await finishJob(jobId, article.id, uniqueUrls, progress);
      return;
    }

    let processed = 0;
    while (progress.cursor < uniqueUrls.length && processed < batchSize) {
      const url = uniqueUrls[progress.cursor];
      const asset = await db.mediaAsset.findUnique({
        where: { url },
        select: { moderationStatus: true, exposure: true, exposureScore: true, violations: true },
      });
      const manual = asset?.moderationStatus === 'MANUAL';
      if (asset && (manual || (
        job.kind === 'ARTICLE_RETRY' && asset.moderationStatus === 'DONE'
        && storedExposure(asset.exposure) !== 'UNREVIEWED'
      ))) {
        const exposure = storedExposure(asset.exposure);
        const previous = manual ? {} : savedDecision(asset.violations);
        progress.images.push({
          url,
          ok: true,
          winner: manual ? 'MANUAL' : previous.winner ?? 'SAVED',
          exposure,
          score: manual ? undefined : asset.exposureScore ?? undefined,
          isSafe: !isNsfwLevel(exposure) && !previous.nsfw,
          violations: [],
        });
        if (isBakeEligible(exposure, blurThreshold))
          await ensureBakedBatch([{ url, articleId: Number(article.id) }], blurThreshold);
        progress.cursor++;
        processed++;
        await saveProgress(jobId, progress);
        continue;
      }
      const base64 = await urlToBase64(url);
      if (!base64) {
        progress.images.push({ url, ok: false, isSafe: true, violations: [], error: '读取图片失败' });
        progress.cursor += 1;
        processed += 1;
        await saveProgress(jobId, progress);
        continue;
      }

      const r = await moderateImageBase64(base64, url);
      if (!r.ok) {
        if (r.skipped) throw new Error('审核服务未配置');
        // 网络级错误：保留已审进度、不推进 cursor，整任务退避重试（重试会重审这张）
        if (r.retryable || (r.message && /请求失败|超时|timeout|ECONN/i.test(r.message))) {
          await saveProgress(jobId, progress);
          throw new Error(r.message);
        }
        // 单张失败（如坏图/服务对该图报错）：记录后跳过，不阻塞其余图片
        progress.images.push({ url, ok: false, isSafe: true, violations: [], error: r.message });
        progress.cursor += 1;
        processed += 1;
        await saveProgress(jobId, progress);
        continue;
      }

      const detections = await detectAnatomy(base64);
      if (env.moderation.detectorUrl && detections === undefined) {
        await saveProgress(jobId, progress);
        throw new Error('部位检测服务未返回有效结果');
      }
      const cls = await applyModerationToMedia(
        url,
        r.scores,
        moderationOptions,
        Number(article.id),
        nsfwLabels,
        detections,
      );
      if (!cls) throw Error('媒体审核结果写入失败');
      progress.images.push({
        url,
        ok: true,
        isSafe: !cls.nsfw,
        exposure: cls.exposure,
        winner: cls.winner,
        score: cls.score,
        scores: r.scores,
        detections,
        violations: violationSnapshot(r.scores, moderationOptions),
      });
      // 达到烘焙阈值 → 生成模糊派生图（等完成再推进，重启后不会漏烤）
      if (isBakeEligible(cls.exposure, blurThreshold)) {
        await ensureBakedBatch([{ url, articleId: Number(article.id) }], blurThreshold).catch(() => {});
      }

      progress.cursor += 1;
      processed += 1;
      await saveProgress(jobId, progress);
    }

    if (progress.cursor < uniqueUrls.length) {
      // 还有图片没审完：进度已落库，任务放回 PENDING 由下一轮接着审（attempts 归零，不算重试失败）
      await saveProgress(jobId, progress);
      await db.moderationJob.updateMany({
        where: { id: jobId, status: 'RUNNING' },
        data: { status: 'PENDING', attempts: 0, runAt: new Date(), error: null },
      });
      return;
    }

    await finishJob(jobId, article.id, uniqueUrls, progress);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const current = await db.moderationJob.findUnique({
      where: { id: jobId },
      select: { attempts: true },
    });
    const attempts = current?.attempts ?? 1;

    if (attempts >= MAX_ATTEMPTS) {
      await db.moderationJob.update({
        where: { id: jobId },
        data: { status: 'FAILED', error: message, finishedAt: new Date() },
      });
      console.warn(`[moderation] 任务 ${jobId} 重试 ${attempts} 次后失败：${message}`);
    } else {
      // 指数退避：10s, 20s, 40s ...
      const backoffMs = Math.min(10_000 * 2 ** (attempts - 1), 5 * 60_000);
      await db.moderationJob.update({
        where: { id: jobId },
        data: { status: 'PENDING', error: message, runAt: new Date(Date.now() + backoffMs) },
      });
      console.warn(
        `[moderation] 任务 ${jobId} 第 ${attempts} 次失败，${backoffMs / 1000}s 后重试：${message}`,
      );
    }
  }
}

/** 回收超时无进展的 RUNNING 任务（进程崩溃/重启遗留），否则后续入队会因去重永远不再审 */
export async function reapStaleModerationJobs(): Promise<number> {
  const db = getDb();
  if (!db) return 0;
  try {
    const cutoff = new Date(Date.now() - STALE_RUNNING_MS);
    const result = await db.moderationJob.updateMany({
      where: { status: 'RUNNING', updatedAt: { lt: cutoff } },
      data: { status: 'PENDING', attempts: 0, error: '任务超时回收，已重新入队', runAt: new Date() },
    });
    if (result.count > 0) console.warn(`[moderation] 回收 ${result.count} 个超时 RUNNING 任务`);
    return result.count;
  } catch (error) {
    console.warn('[moderation] 回收超时任务失败', error);
    return 0;
  }
}

/** 取下一批到期任务并逐个处理 */
async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const db = getDb();
    if (!db) return;
    await reapStaleModerationJobs();
    const due = await db.moderationJob.findMany({
      where: { status: 'PENDING', runAt: { lte: new Date() } },
      orderBy: { runAt: 'asc' },
      take: 5,
      select: { id: true },
    });
    for (const row of due) {
      await runJob(row.id);
    }
  } catch (error) {
    console.warn('[moderation] 轮询出错', error);
  } finally {
    ticking = false;
  }
}

/**
 * 启动后台 worker（幂等）。由站点进程在首个请求时调用一次即可。
 * 未配置审核服务 / 显式关闭 worker 时不启动。
 */
export function startModerationWorker(): void {
  if (started) return;
  if (!env.moderation.worker) return;
  if (!isModerationConfigured()) return;
  started = true;

  console.info(
    `[moderation] worker 已启动，轮询 ${env.moderation.baseUrl}（每 ${POLL_INTERVAL_MS / 1000}s）`,
  );
  timer = setInterval(() => {
    void tick();
  }, POLL_INTERVAL_MS);
  // 不阻止进程退出
  timer.unref?.();
  // 立即跑一次，缩短首篇延迟
  void tick();
}

/** 停止 worker（测试/关闭用） */
export function stopModerationWorker(): void {
  if (timer) clearInterval(timer);
  timer = null;
  started = false;
}
