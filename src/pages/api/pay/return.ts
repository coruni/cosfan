/**
 * 支付同步跳回：GET /api/pay/return
 *
 * 用户在各渠道付完款后，浏览器会被带回这里（return_url）。
 * 注意：**同步跳回不可作为支付成功的依据**（用户可能中途关闭或伪造参数），
 * 真正的到账以 notify 异步回调为准。这里只做一件事：
 * 查一下订单当前状态，把人领到 VIP 页面并带上结果提示。
 */
import type { APIContext } from 'astro';
import { getDb } from '@/lib/db/client';

export const prerender = false;

export async function GET(context: APIContext): Promise<Response> {
  const url = new URL(context.request.url);
  const orderNo = url.searchParams.get('out_trade_no') ?? '';
  const locale = context.locals?.locale === 'en' ? 'en' : 'zh';
  const prefix = locale === 'en' ? '/en' : '';

  let paid = false;
  const db = getDb();
  if (db && orderNo) {
    try {
      const order = await db.order.findUnique({
        where: { orderNo },
        select: { status: true },
      });
      paid = order?.status === 'PAID';
    } catch {
      /* 查询失败按未支付处理 */
    }
  }

  const target = `${prefix}/vip?${paid ? 'success=true' : 'pending=true'}`;
  return context.redirect(target, 302);
}
