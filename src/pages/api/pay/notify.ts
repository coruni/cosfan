/**
 * 支付异步回调统一入口：POST/GET /api/pay/notify
 *
 * 三条渠道都回同一个地址（由配置 payment_notify_url 指定），这里按报文特征分派：
 *   - 带 Wechatpay-Signature 头 / JSON 带 resource → 微信
 *   - urlencoded 且含 money 字段              → 易支付
 *   - 其余 urlencoded（含 total_amount）      → 支付宝
 *
 * 流程一律是：验签 → 确认已支付 → 履约（幂等）→ 按渠道要求的格式应答。
 * 验签失败或未支付时，按渠道格式返回失败，让网关重试 / 停止。
 */
import type { APIContext } from 'astro';
import { getChannel } from '@/lib/payment';
import { fulfillOrder } from '@/lib/api/endpoints';

export const prerender = false;

async function handle(context: APIContext): Promise<Response> {
  const url = new URL(context.request.url);
  const isPost = context.request.method === 'POST';
  const rawBody = isPost ? await context.request.text() : url.search.replace(/^\?/, '');

  // 收集验签需要的头（小写键）
  const headers: Record<string, string | undefined> = {
    'wechatpay-signature': context.request.headers.get('wechatpay-signature') ?? undefined,
    'wechatpay-timestamp': context.request.headers.get('wechatpay-timestamp') ?? undefined,
    'wechatpay-nonce': context.request.headers.get('wechatpay-nonce') ?? undefined,
    'content-type': context.request.headers.get('content-type') ?? undefined,
  };

  // 渠道判定：优先显式 ?channel=，其次按报文特征
  let channelId = url.searchParams.get('channel')?.toUpperCase() ?? '';
  if (!channelId) {
    if (headers['wechatpay-signature'] || rawBody.trimStart().startsWith('{')) {
      channelId = 'WECHAT';
    } else {
      const params = new URLSearchParams(rawBody);
      channelId = params.has('money') ? 'EPAY' : 'ALIPAY';
    }
  }

  const channel = await getChannel(channelId);
  if (!channel) {
    // 渠道不可用（配置被清空等）：给一个中性应答，避免网关无限重试
    return new Response('fail', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }

  const notice = await channel.verify(rawBody, headers);
  const { body, contentType } = channel.ack(notice.ok && notice.paid, notice.message);

  if (!notice.ok) {
    console.warn(`[pay:${channelId}] 回调验签失败：${notice.message}`);
    return new Response(body, { status: 400, headers: { 'Content-Type': contentType } });
  }

  if (!notice.paid) {
    // 验签通过但不是成功状态（如用户取消）：正常应答，不履约
    return new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
  }

  const result = await fulfillOrder(notice.orderNo, {
    tradeNo: notice.tradeNo,
    amount: notice.amount,
    paymentMethod: channelId,
  });

  if (!result.ok) {
    console.warn(`[pay:${channelId}] 履约失败 ${notice.orderNo}：${result.message}`);
    const fail = channel.ack(false, result.message);
    return new Response(fail.body, { status: 400, headers: { 'Content-Type': fail.contentType } });
  }

  console.info(`[pay:${channelId}] 订单 ${notice.orderNo} 支付完成${result.alreadyPaid ? '（重复回调，跳过）' : ''}`);
  return new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
}

export const POST = handle;
export const GET = handle;
