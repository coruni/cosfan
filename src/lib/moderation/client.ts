/**
 * nsfwpy REST 客户端（https://github.com/HG-ha/nsfwpy）。
 *
 * 目标服务（自托管 Docker）：
 *   docker run -p 8000:8000 yiminger/nsfwpy
 *   （内置 FastAPI，启动参数 python -m nsfwpy.server -w，默认 0.0.0.0:8000）
 *
 * 接口：POST /classify
 *   Content-Type: multipart/form-data，文件字段名 image
 *   返回五类概率（和约等于 1）：
 *     {"drawing":0.1,"hentai":0.0,"neutral":0.8,"porn":0.0,"sexy":0.1}
 *   健康检查：GET /health
 *   服务本身不提供鉴权/API Key，部署时靠内网/反代保护。
 *
 * 本客户端只负责「取回原始概率」；类别 → 暴露等级 → 是否 NSFW 的判定
 * 统一在 media/exposure.ts 完成（可用后台配置调整置信度门槛与类别映射）。
 *
 * 这里一律上传二进制（不传 URL），避免把内网地址暴露给识别服务，也避免服务端抓取。
 */
import { env } from '../env';
import { NSFWPY_CATEGORIES } from './categories';

export type { ModerationViolation } from './categories';
export { NSFWPY_CATEGORIES } from './categories';

export interface ModerationResult {
  ok: boolean;
  /** 识别服务未配置时为 true（上层直接跳过，不产生网络请求） */
  skipped?: boolean;
  retryable?: boolean;
  /** nsfwpy 返回的类别概率（只保留有限数值项） */
  scores: Record<string, number>;
  /** 排障用：图片来源 / 请求地址 */
  source?: string;
  message?: string;
}

/** 审核服务是否已配置（未配置时上层直接跳过，不产生网络请求） */
export function isModerationConfigured(): boolean {
  return Boolean(env.moderation.baseUrl);
}

/** 把 nsfwpy 响应规整成 类别→概率 映射，丢弃非数值/非有限项 */
function normalizeScores(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const confidence = Number(value);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1 || value === null) continue;
    const name = String(key).trim().toLowerCase();
    if (!name) continue;
    out[name] = confidence;
  }
  return out;
}

/**
 * 识别单张图片（base64）。
 * 失败不抛异常：网络错误返回 { ok:false }，由队列走退避重试。
 */
export async function moderateImageBase64(base64: string, source?: string): Promise<ModerationResult> {
  if (!isModerationConfigured()) {
    return { ok: false, skipped: true, scores: {}, message: '未配置 NSFWPY_URL' };
  }

  let decoded: Uint8Array;
  try {
    decoded = new Uint8Array(Buffer.from(base64, 'base64'));
  } catch {
    return { ok: false, scores: {}, source, message: '图片 base64 解码失败' };
  }
  if (decoded.length === 0) {
    return { ok: false, scores: {}, source, message: '图片内容为空' };
  }

  const form = new FormData();
  // 复制到独立的 ArrayBuffer 视图，满足 BlobPart 类型约束
  const bytes = new Uint8Array(decoded.length);
  bytes.set(decoded);
  // nsfwpy 的 /classify 只读文件字节（PIL 判格式），文件名固定即可
  form.append('image', new Blob([bytes]), 'image');

  let res: Response;
  try {
    res = await fetch(`${env.moderation.baseUrl.replace(/\/+$/, '')}/classify`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return {
      ok: false,
      scores: {},
      source,
      message: `审核服务请求失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const text = await res.text();
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, retryable: res.ok || res.status >= 500, scores: {}, source, message: `审核服务返回非 JSON（${res.status}）` };
  }

  if (!res.ok) {
    const detail =
      payload && typeof payload === 'object' && 'detail' in payload
        ? String((payload as Record<string, unknown>).detail)
        : text.slice(0, 160);
    return { ok: false, retryable: res.status >= 500 || res.status === 429, scores: {}, source, message: `审核服务返回 ${res.status}：${detail}` };
  }

  const scores = normalizeScores(payload);
  const known = NSFWPY_CATEGORIES.some((name) => scores[name] > 0);
  if (Object.keys(scores).length === 0 || !known) {
    return { ok: false, retryable: true, scores, source, message: '审核服务返回中没有 nsfwpy 类别概率' };
  }

  return { ok: true, scores, source };
}

/** 仅发送到管理员配置的复核服务。异常时不推断为有遮挡。 */
export async function detectAnatomy(base64: string): Promise<Record<string, number> | undefined> {
  if (!env.moderation.detectorUrl) return;
  try {
    const res = await fetch(env.moderation.detectorUrl.replace(/\/+$/, '') + '/detect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(Buffer.from(base64, 'base64')),
      signal: AbortSignal.timeout(20000),
      redirect: 'error',
    });
    if (!res.ok) return;
    const json = await res.json();
    if (!json || typeof json !== 'object' || Array.isArray(json)) return;
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(json)) {
      if (!/^[A-Za-z_]+$/.test(key) || typeof value !== 'number' || value < 0 || value > 1) return;
      const label = key.toUpperCase();
      out[label] = Math.max(out[label] ?? 0, value);
    }
    return out;
  } catch {
    return;
  }
}
