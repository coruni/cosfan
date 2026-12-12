/**
 * 支付渠道统一抽象。
 *
 * 三个渠道（支付宝网页支付 / 微信 APIv3 Native / 易支付聚合网关）
 * 的下单形态与回调验签方式差异很大，但对上层只暴露两件事：
 *   1. create()  —— 拿着订单信息去向网关下单，返回「让用户去付款」的东西
 *                  （一个跳转 URL，或者一张二维码的内容串）
 *   2. verify()  —— 网关异步回调时，验证签名并把原文解析成统一结果
 *
 * 上层（endpoints.createPayment / 回调路由）因此完全不需要区分渠道。
 */

/** 让用户去付款的方式：跳转到第三方页面 / 扫码 */
export type PaymentAction =
  | { kind: 'redirect'; url: string }
  | { kind: 'qrcode'; url: string }
  | { kind: 'form'; html: string };

export interface CreatePaymentInput {
  /** 商户订单号（本系统 Order.orderNo，全局唯一） */
  orderNo: string;
  /** 应付金额，单位：元（两位小数的字符串，避免浮点误差） */
  amount: string;
  /** 商品标题（网关展示用） */
  subject: string;
  /** 同步跳回地址（用户付完款浏览器跳回来的页面） */
  returnUrl: string;
  /** 异步通知地址（网关服务器 POST 我们的接口） */
  notifyUrl: string;
  /** 渠道附属类型：易支付的 alipay / wxpay / usdt；其余渠道忽略 */
  subType?: string;
}

export interface CreatePaymentResult {
  ok: boolean;
  action?: PaymentAction;
  /** 网关交易号（支付宝 trade_no / 微信 transaction_id 只有在回调里才有；下单时可能为空） */
  tradeNo?: string;
  message?: string;
}

/** 异步通知验签 + 解析后的统一结果 */
export interface PaymentNotice {
  ok: boolean;
  /** 是否支付成功（网关明确表示交易成功） */
  paid: boolean;
  /** 商户订单号 */
  orderNo: string;
  /** 网关交易号 */
  tradeNo: string;
  /** 网关回传金额（元） */
  amount: string;
  /** 原始报文（便于排障） */
  raw?: Record<string, string>;
  message?: string;
}

/** 每个渠道实现的能力 */
export interface PaymentChannel {
  readonly id: 'ALIPAY' | 'WECHAT' | 'EPAY';
  /** 凭证是否齐全（缺凭证时上层直接给出「渠道未配置」而不是抛错） */
  isConfigured(): boolean;
  create(input: CreatePaymentInput): Promise<CreatePaymentResult>;
  /**
   * 验签并解析异步回调。
   * @param rawBody 原始请求体（支付宝/易支付是 urlencoded 表单；微信是 JSON）
   * @param headers 请求头（微信验签需要 Wechatpay-Signature 等）
   */
  verify(
    rawBody: string,
    headers: Record<string, string | undefined>,
  ): Promise<PaymentNotice>;
  /** 回调应答体：告诉网关「我收到了，别重试了」 */
  ack(paid: boolean, message?: string): { body: string; contentType: string };
}
