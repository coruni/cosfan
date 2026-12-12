import type { APIContext } from 'astro';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { createTranslator } from '@/lib/i18n';
import { membershipOrderSchema, paymentCreateSchema } from '@/lib/validation/forms';
import { createMembershipOrder, createPayment } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

/**
 * 会员下单 + 创建支付：
 * 1. /order/membership 生成订单
 * 2. /payment/create 换取支付跳转地址
 * 前端拿到 paymentUrl 后自行打开（兼容被拦截的浏览器）。
 */
export async function POST(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  const body = await readBody(context);
  const locale = localeOf(context, body);
  const t = createTranslator(locale);

  if (!session.isAuthenticated) {
    return json({ ok: false, message: t('vip.toast.pleaseLogin') }, 401);
  }

  const planParsed = membershipOrderSchema.safeParse({ plan: body.plan });
  if (!planParsed.success) {
    return json({ ok: false, message: t('vip.toast.createOrderFailed') }, 422);
  }

  const order = await createMembershipOrder(planParsed.data.plan, session.auth);
  if (!order.ok || !order.orderId) {
    return json(
      { ok: false, message: order.message ?? t('vip.toast.orderCreateFailed') },
      400,
    );
  }

  const origin = new URL(context.request.url).origin;
  const paymentParsed = paymentCreateSchema.safeParse({
    orderId: order.orderId,
    paymentMethod: body.paymentMethod,
    type: body.type || undefined,
    // 同步跳回先落到 /api/pay/return 校验订单真实状态，再领到 VIP 页
    returnUrl: `${origin}/api/pay/return`,
  });

  if (!paymentParsed.success) {
    return json({ ok: false, message: t('vip.toast.createPaymentFailed') }, 422);
  }

  const payment = await createPayment(paymentParsed.data, session.auth);
  if (!payment.ok) {
    return json(
      { ok: false, message: payment.message ?? t('vip.toast.createPaymentFailed') },
      400,
    );
  }

  return json({
    ok: true,
    message: t('vip.toast.orderCreating'),
    paymentUrl: payment.paymentUrl ?? null,
    // action.kind：redirect（跳转第三方）/ qrcode（渲染二维码等待扫码）
    action: payment.action ?? null,
    orderId: order.orderId,
    orderNo: payment.orderNo ?? null,
  });
}
