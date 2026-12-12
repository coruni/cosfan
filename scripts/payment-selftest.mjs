/**
 * 支付渠道密码学往返自测（不需要任何真实商户凭证）。
 *
 * 思路：
 *   1. 本地生成一对 RSA 密钥，分别当作「商户私钥 / 平台公钥」；
 *   2. 用渠道实现生成签名 → 再用渠道的 verify() 验签，必须通过；
 *   3. 篡改一个字 → 验签必须失败（证明不是恒真）；
 *   4. 微信回调：本地用 APIv3 密钥做 AES-256-GCM 加密，构造通知体，
 *      用自己的私钥签名，再用渠道的 verify() 解密验签，字段必须对得上；
 *   5. 易支付：MD5 签名往返 + 篡改检测。
 *
 * 直接 `node scripts/payment-selftest.mjs` 运行（Node 22 原生跑 TS 模块）。
 */
import { generateKeyPairSync, createSign, createCipheriv, randomBytes } from 'node:crypto';
import { createAlipayChannel } from '../src/lib/payment/alipay.ts';
import { createWechatChannel } from '../src/lib/payment/wechat.ts';
import { createEpayChannel } from '../src/lib/payment/epay.ts';

let pass = 0;
let fail = 0;
function ok(name, cond) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}`); }
}

function rsaPair() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKey, publicKey };
}

async function testAlipay() {
  console.log('\n[支付宝 RSA2]');
  const merchant = rsaPair(); // 商户私钥 + 商户公钥
  // 用商户这对密钥同时充当「应用私钥」和「支付宝公钥」，只是为了让 verify 有公钥可用
  const ch = createAlipayChannel({
    appId: '2021000000000000',
    gateway: 'https://openapi.alipay.com/gateway.do',
    privateKey: merchant.privateKey,
    publicKey: merchant.publicKey,
  });

  ok('isConfigured() = true', ch.isConfigured());

  const created = await ch.create({
    orderNo: 'CF_TEST_0001',
    amount: '9.90',
    subject: '会员开通 - 1m',
    returnUrl: 'https://x.test/api/pay/return',
    notifyUrl: 'https://x.test/api/pay/notify',
  });
  ok('create() ok 且返回 redirect', created.ok && created.action?.kind === 'redirect');
  ok('跳转 URL 含 sign 参数', created.action?.url?.includes('&sign='));

  // 构造一条「支付宝异步通知」：用同一私钥按官方规则签
  const noticeParams = {
    out_trade_no: 'CF_TEST_0001',
    trade_no: '2026121222001',
    total_amount: '9.90',
    trade_status: 'TRADE_SUCCESS',
    app_id: '2021000000000000',
    sign_type: 'RSA2',
  };
  const content = Object.keys(noticeParams)
    .filter((k) => k !== 'sign' && k !== 'sign_type')
    .sort()
    .map((k) => `${k}=${noticeParams[k]}`)
    .join('&');
  const signer = createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  signer.end();
  const sign = signer.sign(merchant.privateKey, 'base64');

  const body = new URLSearchParams({ ...noticeParams, sign }).toString();
  const notice = await ch.verify(body, {});
  ok('verify() 验签通过', notice.ok);
  ok('识别为已支付', notice.paid);
  ok('orderNo 解析正确', notice.orderNo === 'CF_TEST_0001');
  ok('金额解析正确', notice.amount === '9.90');

  // 篡改金额后必须验签失败
  const tampered = new URLSearchParams({ ...noticeParams, total_amount: '0.01', sign }).toString();
  const bad = await ch.verify(tampered, {});
  ok('篡改金额 → 验签失败', !bad.ok);

  // 应答体：成功应为 "success"
  ok('ack 成功返回 success', ch.ack(true).body === 'success');
}

async function testWechat() {
  console.log('\n[微信支付 APIv3]');
  const merchant = rsaPair();
  const apiKey = randomBytes(16).toString('hex'); // 32 字符 = 32 字节
  const ch = createWechatChannel({
    appId: 'wx_test_appid',
    mchId: '1900000001',
    serialNo: 'SERIAL123',
    apiKey,
    privateKey: merchant.privateKey,
    publicKey: merchant.publicKey,
  });
  ok('isConfigured() = true', ch.isConfigured());
  ok('apiKey 长度 32 字节', Buffer.from(apiKey, 'utf8').length === 32);

  // 构造解密后的业务数据
  const biz = {
    out_trade_no: 'CF_TEST_0002',
    transaction_id: '42000012342026121234567890',
    trade_state: 'SUCCESS',
    amount: { total: 990, payer_total: 990 },
  };
  const plaintext = JSON.stringify(biz);

  // AES-256-GCM 加密（与微信通知同构）
  const nonce = randomBytes(6).toString('hex'); // 12 字节
  const aad = 'transaction';
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(apiKey, 'utf8'), Buffer.from(nonce, 'utf8'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const ciphertext = Buffer.concat([enc, cipher.getAuthTag()]).toString('base64');

  const notifyBody = JSON.stringify({
    id: 'notify-id',
    event_type: 'TRANSACTION.SUCCESS',
    resource: {
      algorithm: 'AEAD_AES_256_GCM',
      ciphertext,
      nonce,
      associated_data: aad,
    },
  });

  // 用商户私钥对 `timestamp\nnonce\nbody\n` 签名，充当微信平台签名
  const ts = String(Math.floor(Date.now() / 1000));
  const n = randomBytes(8).toString('hex');
  const msg = `${ts}\n${n}\n${notifyBody}\n`;
  const signer = createSign('RSA-SHA256');
  signer.update(msg, 'utf8');
  signer.end();
  const sign = signer.sign(merchant.privateKey, 'base64');

  const notice = await ch.verify(notifyBody, {
    'wechatpay-signature': sign,
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': n,
  });
  ok('verify() 验签+解密通过', notice.ok);
  ok('识别为已支付', notice.paid);
  ok('orderNo 解析正确', notice.orderNo === 'CF_TEST_0002');
  ok('金额（分→元）正确', notice.amount === '9.90');
  ok('tradeNo 解析正确', notice.tradeNo === biz.transaction_id);

  // 篡改签名 → 失败
  const bad = await ch.verify(notifyBody, {
    'wechatpay-signature': 'AAAA' + sign.slice(4),
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': n,
  });
  ok('篡改签名 → 验签失败', !bad.ok);

  // 用错误 APIv3 密钥解密 → 失败
  const ch2 = createWechatChannel({
    appId: 'wx_test_appid', mchId: '1900000001', serialNo: 'SERIAL123',
    apiKey: randomBytes(16).toString('hex'), privateKey: merchant.privateKey, publicKey: merchant.publicKey,
  });
  const notice2 = await ch2.verify(notifyBody, {
    'wechatpay-signature': sign, 'wechatpay-timestamp': ts, 'wechatpay-nonce': n,
  });
  ok('错误 APIv3 密钥 → 解密失败', !notice2.ok);
}

async function testEpay() {
  console.log('\n[易支付 MD5]');
  const ch = createEpayChannel({
    gateway: 'https://pay.example.com/submit.php',
    appId: '1001',
    appKey: 'testappkey',
    alipayEnabled: true,
    wxpayEnabled: true,
    usdtEnabled: false,
  });
  ok('isConfigured() = true', ch.isConfigured());

  const created = await ch.create({
    orderNo: 'CF_TEST_0003',
    amount: '9.90',
    subject: '会员开通',
    returnUrl: 'https://x.test/api/pay/return',
    notifyUrl: 'https://x.test/api/pay/notify',
    subType: 'alipay',
  });
  ok('create() 返回 redirect', created.ok && created.action?.kind === 'redirect');
  ok('跳转 URL 含 sign 与 type=alipay', created.action?.url?.includes('sign=') && created.action?.url?.includes('type=alipay'));

  // 模拟易支付回调，按同规则重算 MD5
  const { createHash } = await import('node:crypto');
  const base = {
    pid: '1001',
    out_trade_no: 'CF_TEST_0003',
    trade_no: 'EP20261212001',
    trade_status: 'TRADE_SUCCESS',
    money: '9.90',
    type: 'alipay',
    sign_type: 'MD5',
  };
  const content = Object.keys(base)
    .filter((k) => k !== 'sign' && k !== 'sign_type')
    .sort()
    .map((k) => `${k}=${base[k]}`)
    .join('&');
  const sign = createHash('md5').update(content + 'testappkey', 'utf8').digest('hex');

  const body = new URLSearchParams({ ...base, sign }).toString();
  const notice = await ch.verify(body, {});
  ok('verify() 验签通过', notice.ok);
  ok('识别为已支付', notice.paid);
  ok('orderNo 正确', notice.orderNo === 'CF_TEST_0003');
  ok('金额正确', notice.amount === '9.90');

  const tampered = new URLSearchParams({ ...base, money: '0.01', sign }).toString();
  ok('篡改金额 → 验签失败', !(await ch.verify(tampered, {})).ok);

  ok('ack 成功返回 success', ch.ack(true).body === 'success');
}

(async () => {
  console.log('=== 支付渠道密码学往返自测 ===');
  await testAlipay();
  await testWechat();
  await testEpay();
  console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
  process.exit(fail === 0 ? 0 : 1);
})();
