/**
 * 支付渠道分发器。
 *
 * 上层只跟这里打交道：按 paymentMethod 拿到对应渠道实现，
 * 渠道凭证统一由 loadPaymentConfig 读取。渠道不可用时的判断集中在这里，
 * 避免每个调用点各写一份。
 */
import { loadPaymentConfig } from './config';
import { createAlipayChannel } from './alipay';
import { createWechatChannel } from './wechat';
import { createEpayChannel } from './epay';
import type { PaymentChannel } from './types';

export { loadPaymentConfig, invalidatePaymentConfig } from './config';
export type { PaymentAction, CreatePaymentInput, PaymentChannel } from './types';

export type PaymentMethodId = 'ALIPAY' | 'WECHAT' | 'EPAY';

/** 取渠道实现；渠道未启用或凭证不全时返回 null */
export async function getChannel(method: string): Promise<PaymentChannel | null> {
  const cfg = await loadPaymentConfig();
  const id = String(method).toUpperCase();

  if (id === 'ALIPAY') {
    if (!cfg.alipay.enabled) return null;
    const channel = createAlipayChannel({
      appId: cfg.alipay.appId,
      gateway: cfg.alipay.gateway,
      privateKey: cfg.alipay.privateKey,
      publicKey: cfg.alipay.publicKey,
    });
    return channel.isConfigured() ? channel : null;
  }

  if (id === 'WECHAT') {
    if (!cfg.wechat.enabled) return null;
    const channel = createWechatChannel({
      appId: cfg.wechat.appId,
      mchId: cfg.wechat.mchId,
      serialNo: cfg.wechat.serialNo,
      apiKey: cfg.wechat.apiKey,
      privateKey: cfg.wechat.privateKey,
      publicKey: cfg.wechat.publicKey,
    });
    return channel.isConfigured() ? channel : null;
  }

  if (id === 'EPAY') {
    if (!cfg.epay.enabled) return null;
    const channel = createEpayChannel({
      gateway: cfg.epay.gateway,
      appId: cfg.epay.appId,
      appKey: cfg.epay.appKey,
      alipayEnabled: cfg.epay.alipayEnabled,
      wxpayEnabled: cfg.epay.wxpayEnabled,
      usdtEnabled: cfg.epay.usdtEnabled,
    });
    return channel.isConfigured() ? channel : null;
  }

  return null;
}

/** 渠道是否就绪（给后台/健康检查用） */
export async function channelStatus(): Promise<
  Record<PaymentMethodId, { enabled: boolean; configured: boolean }>
> {
  const cfg = await loadPaymentConfig();
  return {
    ALIPAY: { enabled: cfg.alipay.enabled, configured: Boolean(cfg.alipay.appId && cfg.alipay.privateKey) },
    WECHAT: {
      enabled: cfg.wechat.enabled,
      configured: Boolean(cfg.wechat.mchId && cfg.wechat.privateKey && cfg.wechat.apiKey),
    },
    EPAY: { enabled: cfg.epay.enabled, configured: Boolean(cfg.epay.gateway && cfg.epay.appKey) },
  };
}
