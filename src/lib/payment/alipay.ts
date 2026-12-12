/**
 * 支付宝「电脑网站支付」(alipay.trade.page.pay) —— RSA2 签名。
 *
 * 流程：
 *   1. 拼装公共参数 + biz_content，按字典序拼成待签名串，用应用私钥（PKCS8）签名；
 *   2. 把参数（含 sign）urlencode 后拼到网关地址，得到让用户跳转的 URL；
 *   3. 用户在支付宝完成付款后，支付宝向我们 POST 一条异步通知，
 *      用支付宝公钥验证 sign，确认 trade_status 与金额后视为支付成功。
 *
 * 签名待签串规则（官方）：剔除 sign / sign_type 以外的所有参数，
 * 按 key 升序，用「k=v&k=v」，值是**原始值**（不 urlencode），空值参数不参与签名。
 */
import { createSign, createVerify } from 'node:crypto';
import { normalizePem } from './config';
import type {
  CreatePaymentInput,
  CreatePaymentResult,
  PaymentChannel,
  PaymentNotice,
} from './types';

interface AlipayOptions {
  appId: string;
  gateway: string;
  privateKey: string;
  publicKey: string;
}

function timestamp(): string {
  // 支付宝要求北京时间 yyyy-MM-dd HH:mm:ss；用 UTC+8 手动构造，避免依赖服务器时区
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 19).replace('T', ' ');
}

/** 按官方规则拼待签名串（值用原始值，不编码） */
function buildSignContent(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] != null)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function signRSA2(content: string, privateKeyPem: string): string {
  const signer = createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  signer.end();
  return signer.sign(normalizePem(privateKeyPem, 'PRIVATE'), 'base64');
}

function verifyRSA2(content: string, signature: string, publicKeyPem: string): boolean {
  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(content, 'utf8');
    verifier.end();
    return verifier.verify(normalizePem(publicKeyPem, 'PUBLIC'), signature, 'base64');
  } catch {
    return false;
  }
}

export function createAlipayChannel(opts: AlipayOptions): PaymentChannel {
  const isConfigured = () =>
    Boolean(opts.appId && opts.privateKey && opts.publicKey && opts.gateway);

  return {
    id: 'ALIPAY',
    isConfigured,

    async create(input: CreatePaymentInput): Promise<CreatePaymentResult> {
      if (!isConfigured()) {
        return { ok: false, message: '支付宝未配置（缺少 AppID / 密钥）' };
      }

      const params: Record<string, string> = {
        app_id: opts.appId,
        method: 'alipay.trade.page.pay',
        format: 'JSON',
        charset: 'utf-8',
        sign_type: 'RSA2',
        timestamp: timestamp(),
        version: '1.0',
        notify_url: input.notifyUrl,
        return_url: input.returnUrl,
        biz_content: JSON.stringify({
          out_trade_no: input.orderNo,
          total_amount: input.amount,
          subject: input.subject,
          product_code: 'FAST_INSTANT_TRADE_PAY',
        }),
      };

      let sign = '';
      try {
        sign = signRSA2(buildSignContent(params), opts.privateKey);
      } catch (error) {
        return {
          ok: false,
          message: `支付宝签名失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }

      const query = Object.entries({ ...params, sign })
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');

      return { ok: true, action: { kind: 'redirect', url: `${opts.gateway}?${query}` } };
    },

    async verify(rawBody: string): Promise<PaymentNotice> {
      const params = Object.fromEntries(new URLSearchParams(rawBody)) as Record<string, string>;
      const signature = params.sign ?? '';
      const orderNo = params.out_trade_no ?? '';
      const tradeNo = params.trade_no ?? '';
      const amount = params.total_amount ?? '';

      if (!signature) {
        return { ok: false, paid: false, orderNo, tradeNo, amount, message: '缺少签名' };
      }
      if (!verifyRSA2(buildSignContent(params), signature, opts.publicKey)) {
        return { ok: false, paid: false, orderNo, tradeNo, amount, message: '验签失败' };
      }

      const status = params.trade_status ?? '';
      const paid = status === 'TRADE_SUCCESS' || status === 'TRADE_FINISHED';
      return { ok: true, paid, orderNo, tradeNo, amount, raw: params };
    },

    ack(paid: boolean, message?: string) {
      // 支付宝只认纯文本 success；其它任何内容都会触发重试
      return { body: paid ? 'success' : (message ?? 'fail'), contentType: 'text/plain' };
    },
  };
}
