/**
 * 订单支付状态查询：GET /api/vip/status?orderNo=xxx
 *
 * 扫码支付时前端轮询这个接口；只返回「是否已支付 + 会员到期时间」，
 * 不返回订单明细，避免泄露。仅本人可查。
 */
import type { APIContext } from 'astro';
import { json } from '@/lib/api/handler';
import { getDb } from '@/lib/db/client';
import { getSession } from '@/lib/auth/context';

export const prerender = false;

export async function GET(context: APIContext): Promise<Response> {
  const session = await getSession(context);
  if (!session.isAuthenticated) {
    return json({ ok: false, paid: false, message: 'unauthorized' }, 401);
  }

  const orderNo = new URL(context.request.url).searchParams.get('orderNo') ?? '';
  if (!orderNo) return json({ ok: false, paid: false }, 422);

  const db = getDb();
  if (!db) return json({ ok: false, paid: false }, 503);

  const order = await db.order.findUnique({
    where: { orderNo },
    select: { status: true, userId: true },
  });
  if (!order) return json({ ok: false, paid: false }, 404);

  const userId = Number(session.user?.id ?? 0);
  if (userId && Number(order.userId) !== userId) {
    return json({ ok: false, paid: false, message: 'forbidden' }, 403);
  }

  return json({ ok: true, paid: order.status === 'PAID', status: order.status });
}
