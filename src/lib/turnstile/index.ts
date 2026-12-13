/**
 * Cloudflare Turnstile 服务端配置与校验。
 *
 * 注意：不能走 getPublicConfig —— siteConfigSchema 只白名单了 turnstile_enabled /
 * turnstile_site_key，secret_key 根本没进 schema，会被过滤掉；而且密钥是服务端
 * 才该知道的东西，绝不能出现在任何返回前端的结构里。这里按前缀直查 configs 表，
 * 加进程内短缓存，避免每次校验都打一次库。
 */
import { getDb } from '../db/client';

export interface TurnstileConfig {
  /** 后台开关 */
  enabled: boolean;
  /** 前端渲染用的 site key（公开） */
  siteKey: string;
  /** 服务端 siteverify 用的 secret key（敏感） */
  secretKey: string;
}

const TTL_MS = 30_000;
let cache: { at: number; value: TurnstileConfig } | null = null;

const EMPTY: TurnstileConfig = { enabled: false, siteKey: '', secretKey: '' };

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** siteverify 调用超时：验证页面的用户不该被网络问题卡住 */
const VERIFY_TIMEOUT_MS = 8_000;

/** 读取 Turnstile 配置（含进程内短缓存） */
export async function loadTurnstileConfig(force = false): Promise<TurnstileConfig> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.value;

  const db = getDb();
  if (!db) return EMPTY;

  let rows: Array<{ key: string; value: string | null }> = [];
  try {
    rows = await db.config.findMany({
      where: { key: { startsWith: 'turnstile_' } },
      select: { key: true, value: true },
    });
  } catch {
    return EMPTY;
  }

  const map = new Map<string, string>();
  for (const row of rows) map.set(row.key, (row.value ?? '').trim());

  const enabledRaw = map.get('turnstile_enabled') ?? '';
  const value: TurnstileConfig = {
    enabled: enabledRaw === 'true' || enabledRaw === '1',
    siteKey: map.get('turnstile_site_key') ?? '',
    secretKey: map.get('turnstile_secret_key') ?? '',
  };

  cache = { at: Date.now(), value };
  return value;
}

/** 配置保存后调用，让下次校验读到最新密钥 */
export function invalidateTurnstileConfig(): void {
  cache = null;
}

export interface TurnstileResult {
  ok: boolean;
  /** 未启用时为 true：调用方据此跳过校验而非判定失败 */
  skipped: boolean;
  /** Cloudflare 返回的错误码，便于服务端排查 */
  codes: string[];
}

/**
 * 底层 siteverify 调用：不读配置，便于单独测试与复用。
 * 失败一律返回 ok:false，不抛异常，避免调用方遗漏 try/catch。
 */
export async function siteverify(
  secret: string,
  token: string,
  remoteIp?: string,
): Promise<TurnstileResult> {
  const trimmed = token.trim();
  if (!trimmed) return { ok: false, skipped: false, codes: ['missing-input-response'] };

  const body = new URLSearchParams({ secret, response: trimmed });
  if (remoteIp) body.set('remoteip', remoteIp);

  try {
    const response = await fetch(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });

    if (!response.ok) {
      console.warn(`[turnstile] siteverify HTTP ${response.status}`);
      return { ok: false, skipped: false, codes: [`http-${response.status}`] };
    }

    const payload = (await response.json().catch(() => null)) as
      | { success?: boolean; 'error-codes'?: string[] }
      | null;

    const codes = Array.isArray(payload?.['error-codes']) ? payload['error-codes'] : [];
    const ok = payload?.success === true;

    if (!ok && codes.length > 0) {
      console.warn(`[turnstile] 校验失败: ${codes.join(', ')}`);
    }

    return { ok, skipped: false, codes };
  } catch (error) {
    const reason = error instanceof Error ? error.name : 'unknown';
    console.warn(`[turnstile] siteverify 请求异常: ${reason}`);
    return { ok: false, skipped: false, codes: [`request-failed:${reason}`] };
  }
}

/**
 * 校验 Turnstile token。
 *
 * 失败即拒绝（fail closed）：开启了验证但缺 secret key 属于配置错误，
 * 此时放行等于验证形同虚设，所以明确拒绝并记录日志。
 */
export async function verifyTurnstileToken(
  token: string,
  remoteIp?: string,
): Promise<TurnstileResult> {
  const config = await loadTurnstileConfig();

  if (!config.enabled) return { ok: true, skipped: true, codes: [] };

  if (!config.secretKey) {
    console.warn('[turnstile] 已开启人机验证但未配置 turnstile_secret_key，校验一律拒绝');
    return { ok: false, skipped: false, codes: ['missing-secret-key'] };
  }

  return siteverify(config.secretKey, token, remoteIp);
}
