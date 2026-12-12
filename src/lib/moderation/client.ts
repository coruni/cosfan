/**
 * openmoderate REST 客户端。
 *
 * 目标服务（自托管 Docker）：
 *   docker run -p 8000:8000 -e OPENMODERATE_API_KEY=change-me \
 *     ghcr.io/karammm/openmoderate:latest
 *
 * 接口：POST /v1/moderate/json
 *   入参 {"image_base64": "<b64>"} 或 {"url": "..."}（url 默认关闭）
 *   返回 {"source","is_safe","violations":[{"name","confidence","parent","threshold"}],"labels":[...]}
 *
 * 这里一律走 base64 上传（不依赖目标服务的 URL 抓取白名单，也不把内网地址暴露给它）。
 */
import { env } from '../env';

export interface ModerationViolation {
  name: string;
  parent?: string;
  confidence: number;
  threshold?: number;
}

export interface ModerationResult {
  ok: boolean;
  /** 目标服务不可达 / 未配置时为 false */
  skipped?: boolean;
  isSafe: boolean;
  violations: ModerationViolation[];
  source?: string;
  message?: string;
}

/** 审核服务是否已配置（未配置时上层直接跳过，不产生网络请求） */
export function isModerationConfigured(): boolean {
  return Boolean(env.moderation.baseUrl);
}

/**
 * 审核单张图片（base64）。
 * 失败不抛异常：网络错误返回 { ok:false }，由队列走退避重试。
 */
export async function moderateImageBase64(base64: string, source?: string): Promise<ModerationResult> {
  if (!isModerationConfigured()) {
    return { ok: false, skipped: true, isSafe: true, violations: [], message: '未配置 OPENMODERATE_URL' };
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.moderation.apiKey) headers['X-API-Key'] = env.moderation.apiKey;

  let res: Response;
  try {
    res = await fetch(`${env.moderation.baseUrl.replace(/\/+$/, '')}/v1/moderate/json`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ image_base64: base64 }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    return {
      ok: false,
      isSafe: true,
      violations: [],
      source,
      message: `审核服务请求失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const text = await res.text();
  let payload: {
    is_safe?: boolean;
    violations?: Array<{ name: string; confidence?: number; parent?: string; threshold?: number }>;
    source?: string;
    detail?: unknown;
  } = {};
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, isSafe: true, violations: [], source, message: `审核服务返回非 JSON（${res.status}）` };
  }

  if (!res.ok) {
    return {
      ok: false,
      isSafe: true,
      violations: [],
      source,
      message: `审核服务返回 ${res.status}：${text.slice(0, 160)}`,
    };
  }

  const violations = (payload.violations ?? []).map((v) => ({
    name: String(v.name ?? ''),
    parent: v.parent ? String(v.parent) : undefined,
    confidence: Number(v.confidence ?? 0),
    threshold: v.threshold !== undefined ? Number(v.threshold) : undefined,
  }));

  return {
    ok: true,
    isSafe: payload.is_safe !== false,
    violations,
    source: payload.source ?? source,
  };
}
