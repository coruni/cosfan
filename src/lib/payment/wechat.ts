/**
 * 微信支付 APIv3 —— Native 下单 + 回调验签解密。
 *
 * 下单：
 *   POST https://api.mch.weixin.qq.com/v3/pay/transactions/native
 *   请求头 Authorization 用「商户私钥」对
 *   `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY\n` 做 RSA-SHA256 签名。
 *   返回 { code_url } —— 这就是二维码内容串，前端渲染成二维码让用户扫。
 *
 * 回调：
 *   1. 用「微信支付平台公钥」对 `TIMESTAMP\nNONCE\nBODY\n` 验签（Wechatpay-Signature）；
 *   2. 用 APIv3 密钥（32 字节）以 AES-256-GCM 解密 resource.ciphertext；
 *   3. 解密结果是 JSON，含 out_trade_no / transaction_id / trade_state / amount。
 *
 * 说明：新商户号普遍使用「微信支付公钥」模式（而非旧的平台证书下载），
 * 因此这里直接用 payment_wechat_public_key 验签，省掉证书轮换的复杂度。
 */
import { createSign, createVerify, createDecipheriv, randomUUID } from 'node:crypto';
import { normalizePem } from './config';
import type {
  CreatePaymentInput,
  CreatePaymentResult,
  PaymentChannel,
  PaymentNotice,
} from './types';

interface WechatOptions {
  appId: string;
  mchId: string;
  serialNo: string;
  apiKey: string;
  privateKey: string;
  publicKey: string;
}

const API_BASE = 'https://api.mch.weixin.qq.com';

function signRequest(
  privateKeyPem: string,
  method: string,
  pathWithQuery: string,
  body: string,
): { signature: string; timestamp: string; nonce: string } {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID().replace(/-/g, '');
  const message = `${method}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${body}\n`;
  const signer = createSign('RSA-SHA256');
  signer.update(message, 'utf8');
  signer.end();
  const signature = signer.sign(normalizePem(privateKeyPem, 'PRIVATE'), 'base64');
  return { signature, timestamp, nonce };
}

function authHeader(
  mchId: string,
  serialNo: string,
  s: { signature: string; timestamp: string; nonce: string },
): string {
  return (
    'WECHATPAY2-SHA256-RSA2048 ' +
    `mchid="${mchId}",nonce_str="${s.nonce}",timestamp="${s.timestamp}",` +
    `serial_no="${serialNo}",signature="${s.signature}"`
  );
}

/** 分 → 元（两位小数字符串） */
function fenToYuan(fen: number | string): string {
  const n = Number(fen) || 0;
  return (n / 100).toFixed(2);
}

function verifyNotify(
  timestamp: string,
  nonce: string,
  body: string,
  signature: string,
  publicKeyPem: string,
): boolean {
  try {
    const message = `${timestamp}\n${nonce}\n${body}\n`;
    const verifier = createVerify('RSA-SHA256');
    verifier.update(message, 'utf8');
    verifier.end();
    return verifier.verify(normalizePem(publicKeyPem, 'PUBLIC'), signature, 'base64');
  } catch {
    return false;
  }
}

/** AES-256-GCM 解密回调 resource */
function decryptResource(
  apiKey: string,
  resource: {
    ciphertext: string;
    nonce: string;
    associated_data?: string;
  },
): string {
  const key = Buffer.from(apiKey, 'utf8');
  if (key.length !== 32) throw new Error('APIv3 密钥必须是 32 字节');
  const data = Buffer.from(resource.ciphertext, 'base64');
  // GCM 密文尾部 16 字节是 auth tag
  const authTag = data.subarray(data.length - 16);
  const ciphertext = data.subarray(0, data.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(resource.nonce, 'utf8'));
  decipher.setAuthTag(authTag);
  if (resource.associated_data) {
    decipher.setAAD(Buffer.from(resource.associated_data, 'utf8'));
  }
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function createWechatChannel(opts: WechatOptions): PaymentChannel {
  const isConfigured = () =>
    Boolean(
      opts.appId &&
        opts.mchId &&
        opts.serialNo &&
        opts.apiKey &&
        opts.privateKey &&
        opts.publicKey,
    );

  return {
    id: 'WECHAT',
    isConfigured,

    async create(input: CreatePaymentInput): Promise<CreatePaymentResult> {
      if (!isConfigured()) {
        return { ok: false, message: '微信支付未配置（缺少 AppID / 商户号 / 密钥）' };
      }

      const path = '/v3/pay/transactions/native';
      const totalFen = Math.round(Number(input.amount) * 100);
      const body = JSON.stringify({
        appid: opts.appId,
        mchid: opts.mchId,
        description: input.subject,
        out_trade_no: input.orderNo,
        notify_url: input.notifyUrl,
        amount: { total: totalFen, currency: 'CNY' },
      });

      let res: Response;
      try {
        const s = signRequest(opts.privateKey, 'POST', path, body);
        res = await fetch(`${API_BASE}${path}`, {
          method: 'POST',
          headers: {
            Authorization: authHeader(opts.mchId, opts.serialNo, s),
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body,
        });
      } catch (error) {
        return {
          ok: false,
          message: `微信下单请求失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }

      const text = await res.text();
      let parsed: { code_url?: string; code?: string; message?: string } = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        /* 非 JSON，走兜底 */
      }

      if (!res.ok || !parsed.code_url) {
        return {
          ok: false,
          message: `微信下单失败（${res.status}）：${parsed.message ?? text.slice(0, 120)}`,
        };
      }

      return { ok: true, action: { kind: 'qrcode', url: parsed.code_url } };
    },

    async verify(rawBody, headers): Promise<PaymentNotice> {
      const timestamp = headers['wechatpay-timestamp'] ?? '';
      const nonce = headers['wechatpay-nonce'] ?? '';
      const signature = headers['wechatpay-signature'] ?? '';

      if (!timestamp || !nonce || !signature) {
        return {
          ok: false,
          paid: false,
          orderNo: '',
          tradeNo: '',
          amount: '',
          message: '缺少微信支付签名头',
        };
      }
      if (!verifyNotify(timestamp, nonce, rawBody, signature, opts.publicKey)) {
        return {
          ok: false,
          paid: false,
          orderNo: '',
          tradeNo: '',
          amount: '',
          message: '微信通知验签失败',
        };
      }

      let payload: {
        resource?: { ciphertext: string; nonce: string; associated_data?: string };
      };
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return {
          ok: false,
          paid: false,
          orderNo: '',
          tradeNo: '',
          amount: '',
          message: '通知体不是合法 JSON',
        };
      }

      if (!payload.resource?.ciphertext) {
        return {
          ok: false,
          paid: false,
          orderNo: '',
          tradeNo: '',
          amount: '',
          message: '通知缺少 resource',
        };
      }

      let decrypted: {
        out_trade_no?: string;
        transaction_id?: string;
        trade_state?: string;
        amount?: { total?: number; payer_total?: number };
      };
      try {
        decrypted = JSON.parse(decryptResource(opts.apiKey, payload.resource));
      } catch (error) {
        return {
          ok: false,
          paid: false,
          orderNo: '',
          tradeNo: '',
          amount: '',
          message: `通知解密失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }

      return {
        ok: true,
        paid: decrypted.trade_state === 'SUCCESS',
        orderNo: decrypted.out_trade_no ?? '',
        tradeNo: decrypted.transaction_id ?? '',
        amount: fenToYuan(decrypted.amount?.payer_total ?? decrypted.amount?.total ?? 0),
      };
    },

    ack(paid: boolean, message?: string) {
      // 成功返回 200 + 空 JSON；失败返回 4xx JSON，微信会重试
      return {
        body: paid ? '{"code":"SUCCESS","message":"成功"}' : JSON.stringify({ code: 'FAIL', message: message ?? '失败' }),
        contentType: 'application/json',
      };
    },
  };
}
