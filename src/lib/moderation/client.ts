/**
 * openmoderate REST 客户端。
 *
 * 目标服务（自托管 Docker）：
 *   docker run -p 8000:8000 -e OPENMODERATE_API_KEY=change-me \
 *     ghcr.io/karammm/openmoderate:latest
 *
 * 接口：POST /v1/moderate/json
 *   入参 {"image_base64": "<b64>"} 或 {"url": "..."}（url 默认关闭）
 *   返回 {
 *     "source": null,
 *     "is_safe": true,
 *     "violations": [{"name","confidence","parent","threshold"}],  // 仅超阈值
 *     "labels":     [{"name","confidence","parent","threshold"}]   // 全量
 *   }
 *
 * 注意两个数组的语义差别（判定边界就建立在这上面）：
 *   violations —— 只有**置信度超过该类别自身 threshold** 的项，是服务的正式结论；
 *   labels     —— 全部类别连同置信度，含大量未达阈值的低分噪声
 *                 （实测纯色图 nudity 也能到 0.29，服务阈值 0.5）。
 * 因此判定一律以 violations 为准，labels 只作为排障依据（回答「为什么没判敏感」）。
 *
 * `parent` 是官方分级轴，实测取值与 /v1/categories 一致：
 *   explicit（nudity / sexual_activity）、suggestive（suggestive）、
 *   violence（violence / gore / weapons）、hate、drugs、self_harm、substances。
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
  /** 超阈值的类别（判定依据） */
  violations: ModerationViolation[];
  /** 全量类别（排障用，不参与判定） */
  labels?: ModerationViolation[];
  source?: string;
  message?: string;
}

/** 审核服务是否已配置（未配置时上层直接跳过，不产生网络请求） */
export function isModerationConfigured(): boolean {
  return Boolean(env.moderation.baseUrl);
}

/** 把服务返回的违规项规整成统一结构，丢弃无效项 */
function normalizeItems(raw: unknown): ModerationViolation[] {
  if (!Array.isArray(raw)) return [];
  const out: ModerationViolation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? '').trim();
    if (!name) continue;
    const confidence = Number(rec.confidence ?? 0);
    if (!Number.isFinite(confidence)) continue;
    out.push({
      name,
      parent: rec.parent ? String(rec.parent) : undefined,
      confidence,
      threshold:
        rec.threshold !== undefined && rec.threshold !== null && Number.isFinite(Number(rec.threshold))
          ? Number(rec.threshold)
          : undefined,
    });
  }
  return out;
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
    violations?: unknown;
    labels?: unknown;
    source?: string;
    detail?: unknown;
  } = {};
  try {
    payload = JSON.parse(text);
  } catch {
    return { ok: false, isSafe: true, violations: [], source, message: `审核服务返回非 JSON（${res.status}）` };
  }

  if (!res.ok) {
    const detail = typeof payload?.detail === 'string' ? payload.detail : text.slice(0, 160);
    return {
      ok: false,
      isSafe: true,
      violations: [],
      source,
      message: `审核服务返回 ${res.status}：${detail}`,
    };
  }

  const violations = normalizeItems(payload.violations);
  const labels = normalizeItems(payload.labels);

  return {
    ok: true,
    // 以 violations 是否为空为准：服务自己算好的结论，避免被 labels 里的低分噪声干扰
    isSafe: payload.is_safe !== false && violations.length === 0,
    violations,
    labels,
    source: payload.source ?? source ?? undefined,
  };
}
