import { privateGet, privateSet } from '../cache/private';
import { cacheDel } from '../cache';
/**
 * 支付凭证配置读取。
 *
 * 注意：不能走 getPublicConfig —— siteConfigSchema 只白名单了 payment_*_enabled
 * 这几个开关，app_id / 私钥 / mch_id 等敏感凭证根本没进 schema，会被过滤掉。
 * 支付是服务端行为，这些键也绝不该暴露给前端，所以这里直接按前缀查 configs 表，
 * 并且使用加密共享缓存 + 短 TTL，避免每次下单都打一次库。
 */
import { getDb } from '../db/client';

export interface PaymentConfig {
  notifyUrl: string;
  returnUrl: string;
  alipay: {
    enabled: boolean;
    appId: string;
    gateway: string;
    privateKey: string;
    publicKey: string;
  };
  wechat: {
    enabled: boolean;
    appId: string;
    mchId: string;
    serialNo: string;
    apiKey: string;
    privateKey: string;
    publicKey: string;
  };
  epay: {
    enabled: boolean;
    gateway: string;
    appId: string;
    appKey: string;
    notifyUrl: string;
    alipayEnabled: boolean;
    wxpayEnabled: boolean;
    usdtEnabled: boolean;
  };
}


function str(map: Map<string, string>, key: string): string {
  return (map.get(key) ?? '').trim();
}

function bool(map: Map<string, string>, key: string): boolean {
  const v = str(map, key);
  return v === 'true' || v === '1';
}

const EMPTY: PaymentConfig = {
  notifyUrl: '',
  returnUrl: '',
  alipay: { enabled: false, appId: '', gateway: '', privateKey: '', publicKey: '' },
  wechat: {
    enabled: false,
    appId: '',
    mchId: '',
    serialNo: '',
    apiKey: '',
    privateKey: '',
    publicKey: '',
  },
  epay: {
    enabled: false,
    gateway: '',
    appId: '',
    appKey: '',
    notifyUrl: '',
    alipayEnabled: false,
    wxpayEnabled: false,
    usdtEnabled: false,
  },
};

/** 读取支付配置（含加密共享短缓存） */
export async function loadPaymentConfig(force = false): Promise<PaymentConfig> {
  const hit = force ? null : await privateGet<PaymentConfig>('config:private:payment');
  if (hit !== null) return hit;

  const db = getDb();
  if (!db) return EMPTY;

  let rows: Array<{ key: string; value: string | null }> = [];
  try {
    rows = await db.config.findMany({
      where: { key: { startsWith: 'payment_' } },
      select: { key: true, value: true },
    });
  } catch {
    return EMPTY;
  }

  const map = new Map<string, string>();
  for (const row of rows) map.set(row.key, row.value ?? '');

  const value: PaymentConfig = {
    notifyUrl: str(map, 'payment_notify_url'),
    returnUrl: str(map, 'payment_return_url'),
    alipay: {
      enabled: bool(map, 'payment_alipay_enabled'),
      appId: str(map, 'payment_alipay_app_id'),
      gateway: str(map, 'payment_alipay_gateway') || 'https://openapi.alipay.com/gateway.do',
      privateKey: str(map, 'payment_alipay_private_key'),
      publicKey: str(map, 'payment_alipay_public_key'),
    },
    wechat: {
      enabled: bool(map, 'payment_wechat_enabled'),
      appId: str(map, 'payment_wechat_app_id'),
      mchId: str(map, 'payment_wechat_mch_id'),
      serialNo: str(map, 'payment_wechat_serial_no'),
      apiKey: str(map, 'payment_wechat_api_key'),
      privateKey: str(map, 'payment_wechat_private_key'),
      publicKey: str(map, 'payment_wechat_public_key'),
    },
    epay: {
      enabled: bool(map, 'payment_epay_enabled'),
      gateway: str(map, 'payment_epay_gateway'),
      appId: str(map, 'payment_epay_app_id'),
      appKey: str(map, 'payment_epay_app_key'),
      notifyUrl: str(map, 'payment_epay_notify_url'),
      alipayEnabled: bool(map, 'payment_epay_alipay_enabled'),
      wxpayEnabled: bool(map, 'payment_epay_wxpay_enabled'),
      usdtEnabled: bool(map, 'payment_epay_usdt_enabled'),
    },
  };

  await privateSet('config:private:payment', value);
  return value;
}

/** 配置保存后调用，让下次下单读到最新凭证 */
export function invalidatePaymentConfig() {
  return cacheDel('config:private:payment');
}

/**
 * 把配置里常见的 PEM 变形统一成标准格式。
 * 运营在后台粘贴私钥时，往往是从别处复制的「裸 base64」或换行被吞掉的一行文本，
 * OpenSSL 会直接拒绝。这里做一次归一化：
 *   - 已含 BEGIN/END 的保持原样（仅补换行）
 *   - 裸 base64 → 按 64 字符折行并套上 PEM 头尾
 */
export function normalizePem(raw: string, kind: 'PRIVATE' | 'PUBLIC'): string {
  const text = (raw ?? '').trim();
  if (!text) return '';
  if (text.includes('-----BEGIN')) {
    // 把可能被压成一行的 PEM 重新按 64 列排布正文
    const match = text.match(/-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/);
    if (!match) return text;
    const label = match[1];
    const body = match[2].replace(/\s+/g, '');
    return `-----BEGIN ${label}-----\n${wrap64(body)}\n-----END ${label}-----`;
  }
  const body = text.replace(/\s+/g, '');
  if (!body) return '';
  const label = kind === 'PRIVATE' ? 'PRIVATE KEY' : 'PUBLIC KEY';
  return `-----BEGIN ${label}-----\n${wrap64(body)}\n-----END ${label}-----`;
}

function wrap64(body: string): string {
  return body.replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
}
