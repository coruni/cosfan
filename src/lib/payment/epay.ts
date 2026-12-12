/**
 * 易支付（聚合网关，如 彩虹易支付 / 码支付一类）—— MD5 签名。
 *
 * 这是国内小型站点最常见的「一个网关接支付宝+微信+USDT」方案。
 * 下单：把参数按 key 升序拼成 `k=v&k=v` 再追加密钥做 MD5，得到 sign；
 *       然后拼到网关地址上，用户跳转过去选支付方式付款。
 * 回调：网关 GET/POST 回来一批参数（含 sign、sign_type=MD5），
 *       用同样规则重算 MD5 对比；一致且 trade_status=TRADE_SUCCESS 即成功。
 *
 * 注意易支付各家实现细节有差异，这里遵循最通用的「彩虹易支付」规范：
 *   pid / type / out_trade_no / notify_url / return_url / name / money / sign / sign_type
 */
import { createHash } from 'node:crypto';
import type {
  CreatePaymentInput,
  CreatePaymentResult,
  PaymentChannel,
  PaymentNotice,
} from './types';

interface EpayOptions {
  gateway: string;
  appId: string;
  appKey: string;
  alipayEnabled: boolean;
  wxpayEnabled: boolean;
  usdtEnabled: boolean;
}

/** 待签串：按 key 升序，剔除 sign / sign_type / 空值，k=v 用 & 连接 */
function buildSignContent(params: Record<string, string>): string {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] != null)
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

function md5(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex');
}

/** 易支付的 type 映射；未指定时按开通情况兜底 */
function resolveType(opts: EpayOptions, subType?: string): string {
  const t = (subType ?? '').toLowerCase();
  if (t === 'alipay' && opts.alipayEnabled) return 'alipay';
  if (t === 'wxpay' && opts.wxpayEnabled) return 'wxpay';
  if (t === 'usdt' && opts.usdtEnabled) return 'usdt';
  if (opts.alipayEnabled) return 'alipay';
  if (opts.wxpayEnabled) return 'wxpay';
  if (opts.usdtEnabled) return 'usdt';
  return 'alipay';
}

export function createEpayChannel(opts: EpayOptions): PaymentChannel {
  const isConfigured = () => Boolean(opts.gateway && opts.appId && opts.appKey);

  return {
    id: 'EPAY',
    isConfigured,

    async create(input: CreatePaymentInput): Promise<CreatePaymentResult> {
      if (!isConfigured()) {
        return { ok: false, message: '易支付未配置（缺少网关 / 商户号 / 密钥）' };
      }

      const params: Record<string, string> = {
        pid: opts.appId,
        type: resolveType(opts, input.subType),
        out_trade_no: input.orderNo,
        notify_url: input.notifyUrl,
        return_url: input.returnUrl,
        name: input.subject,
        money: input.amount,
        sign_type: 'MD5',
      };
      params.sign = md5(buildSignContent(params) + opts.appKey);

      const query = Object.entries(params)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');

      // 易支付网关通常是 submit.php 形式；配置里给了完整地址就原样用
      const base = opts.gateway.replace(/\/+$/, '');
      const url = base.includes('?') ? `${base}&${query}` : `${base}?${query}`;
      return { ok: true, action: { kind: 'redirect', url } };
    },

    async verify(rawBody: string): Promise<PaymentNotice> {
      const params = Object.fromEntries(new URLSearchParams(rawBody)) as Record<string, string>;
      const signature = (params.sign ?? '').toLowerCase();
      const orderNo = params.out_trade_no ?? '';
      const tradeNo = params.trade_no ?? '';
      const amount = params.money ?? '';

      if (!signature) {
        return { ok: false, paid: false, orderNo, tradeNo, amount, message: '缺少签名' };
      }

      const expected = md5(buildSignContent(params) + opts.appKey).toLowerCase();
      if (expected !== signature) {
        return { ok: false, paid: false, orderNo, tradeNo, amount, message: '验签失败' };
      }

      const paid = params.trade_status === 'TRADE_SUCCESS';
      return { ok: true, paid, orderNo, tradeNo, amount, raw: params };
    },

    ack(paid: boolean, message?: string) {
      // 易支付认纯文本 success
      return { body: paid ? 'success' : (message ?? 'fail'), contentType: 'text/plain' };
    },
  };
}
