/**
 * 多 S3 存储自测（不需要真实 S3 / 数据库）。
 *
 * 起一个本地假的 S3 服务，校验：
 *   1. SigV4 签名（客户端签完后由测试端独立重算比对）；
 *   2. 配额轮询（A 满/超配额后自动换 B）；
 *   3. 服务端返回 507/配额错误 → 标记已满并切换；
 *   4. 首次用量通过 ListObjectsV2 校准；
 *   5. 全部不可用时的本地回退 / 失败分支；
 *   6. parseBackends、公开 URL 推导、配额错误识别等纯函数。
 *
 * 运行：
 *   DATABASE_URL= node --import ./scripts/ts-loader.mjs scripts/storage-selftest.mjs
 */
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildObjectTarget,
  isQuotaError,
  s3ListUsage,
  s3PublicUrl,
} from '../src/lib/storage/s3.ts';
import { parseBackends } from '../src/lib/storage/config.ts';
import {
  resetStorageState,
  storageUsageSnapshot,
  storeImageWithConfig,
} from '../src/lib/storage/index.ts';

let pass = 0;
let fail = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function sha256hex(data) {
  return createHash('sha256').update(data).digest('hex');
}
function hmac(key, data) {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** 独立重算 SigV4 签名，验证客户端实现 */
function verifySignature(req, body, creds) {
  const auth = req.headers.authorization ?? '';
  const match = auth.match(
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/,
  );
  if (!match) return 'Authorization 头格式不对';
  const [, ak, dateStamp, region, service, signedHeadersRaw, signature] = match;
  const secret = creds[ak];
  if (!secret) return `未知 access key ${ak}`;

  const url = new URL(req.url, 'http://fake');
  const signedNames = signedHeadersRaw.split(';');
  const canonicalHeaders = signedNames
    .map((name) => {
      const value = String(req.headers[name] ?? '').trim().replace(/\s+/g, ' ');
      return `${name}:${value}\n`;
    })
    .join('');
  const query = (url.search ? url.search.slice(1) : '')
    .split('&')
    .filter(Boolean)
    .sort()
    .join('&');
  const payloadHash = sha256hex(body);
  if (payloadHash !== req.headers['x-amz-content-sha256']) return 'payload hash 不一致';

  const canonicalRequest = [
    req.method,
    url.pathname,
    query,
    canonicalHeaders,
    signedHeadersRaw,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], scope, sha256hex(canonicalRequest)].join(
    '\n',
  );
  let key = hmac(`AWS4${secret}`, dateStamp);
  key = hmac(key, region);
  key = hmac(key, service);
  key = hmac(key, 'aws4_request');
  const expected = createHmac('sha256', key).update(stringToSign, 'utf8').digest('hex');
  if (expected !== signature) return `签名不匹配: 期望 ${expected} 实际 ${signature}`;
  return '';
}

function xmlEsc(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function startFakeS3(creds) {
  /** bucket -> Map<key, Buffer> */
  const buckets = new Map();
  const stats = {
    puts: [],
    lists: [],
    /** bucket -> 'full' | 'error' | undefined */
    failMode: new Map(),
    signatureErrors: [],
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://fake');

    const sigError = verifySignature(req, body, creds);
    if (sigError) {
      stats.signatureErrors.push(`${req.method} ${req.url}: ${sigError}`);
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      return;
    }

    const segments = url.pathname.replace(/^\/+/, '').split('/');
    const bucket = segments[0] ?? '';
    const key = segments.slice(1).join('/');
    if (!buckets.has(bucket)) buckets.set(bucket, new Map());
    const objects = buckets.get(bucket);

    if (req.method === 'PUT') {
      stats.puts.push({ bucket, key, size: body.length });
      const mode = stats.failMode.get(bucket);
      if (mode === 'full') {
        res.writeHead(507, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>XMinioStorageFull</Code><Message>storage full</Message></Error>');
        return;
      }
      if (mode === 'denied') {
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        res.end('<Error><Code>AccessDenied</Code></Error>');
        return;
      }
      objects.set(decodeURIComponent(key), body);
      res.writeHead(200, { ETag: `"${sha256hex(body).slice(0, 16)}"` });
      res.end();
      return;
    }

    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      stats.lists.push({ bucket, prefix });
      const entries = [...objects.entries()]
        .filter(([name]) => name.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      const xml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ListBucketResult>',
        `<Name>${xmlEsc(bucket)}</Name>`,
        `<Prefix>${xmlEsc(prefix)}</Prefix>`,
        `<IsTruncated>false</IsTruncated>`,
        ...entries.map(
          ([name, data]) =>
            `<Contents><Key>${xmlEsc(name)}</Key><Size>${data.length}</Size></Contents>`,
        ),
        '</ListBucketResult>',
      ].join('');
      res.writeHead(200, { 'Content-Type': 'application/xml' });
      res.end(xml);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        endpoint: `http://127.0.0.1:${port}`,
        stats,
        buckets,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function main() {
  console.log('[纯函数]');
  const creds = { AK_A: 'SECRET_A', AK_B: 'SECRET_B' };
  const fake = await startFakeS3(creds);

  const parsed = parseBackends(
    JSON.stringify([
      {
        id: 'a',
        endpoint: fake.endpoint,
        bucket: 'bucket-a',
        access_key: 'AK_A',
        secret_key: 'SECRET_A',
        quota_mb: 1,
        public_base: 'https://cdn.example.com/',
      },
      {
        name: 'B 备用',
        endpoint: fake.endpoint,
        region: 'ap-east-1',
        bucket: 'bucket-b',
        accessKey: 'AK_B',
        secretKey: 'SECRET_B',
        quota_gb: 2,
        force_path_style: false,
      },
      { endpoint: fake.endpoint, bucket: 'broken' },
    ]),
  );
  ok('parseBackends 跳过不完整条目', parsed.length === 2);
  ok('后端 A 配额换算', parsed[0].quotaBytes === 1024 * 1024);
  ok('public_base 去尾斜杠', parsed[0].publicBase === 'https://cdn.example.com');
  ok('后端 B 默认值/别名', parsed[1].id === 'B 备用' && parsed[1].region === 'ap-east-1' && parsed[1].quotaBytes === 2 * 1024 ** 3 && parsed[1].forcePathStyle === false);
  ok('默认 prefix=uploads', parsed[0].prefix === 'uploads');

  const backendA = {
    ...parsed[0],
    quotaBytes: 0,
    prefix: 'uploads',
    publicBase: '',
  };
  const backendB = {
    ...parsed[0],
    id: 'b',
    accessKey: 'AK_B',
    secretKey: 'SECRET_B',
    bucket: 'bucket-b',
    region: 'ap-east-1',
    prefix: 'uploads',
    publicBase: '',
    forcePathStyle: true,
  };
  const cfg = (over = {}) => ({
    mode: 's3',
    fallbackLocal: false,
    backends: [backendA, backendB],
    ...over,
  });

  ok(
    'path-style URL',
    buildObjectTarget(backendA, 'uploads/2026/12/a.avif').url ===
      `${fake.endpoint}/bucket-a/uploads/2026/12/a.avif`,
  );
  const virtual = buildObjectTarget({ ...backendA, forcePathStyle: false }, 'k/x.avif');
  ok('virtual-host URL', virtual.host === 'bucket-a.127.0.0.1' || virtual.url.includes('bucket-a.'), virtual.url);
  ok('publicBase URL', s3PublicUrl({ ...backendA, publicBase: 'https://cdn.test' }, 'uploads/a.jpg') === 'https://cdn.test/uploads/a.jpg');
  ok('507 识别为满', isQuotaError(507, '') === true);
  ok('QuotaExceeded 识别为满', isQuotaError(403, '<Code>QuotaExceeded</Code>') === true);
  ok('普通 AccessDenied 不算满', isQuotaError(403, '<Code>AccessDenied</Code>') === false);

  console.log('\n[SigV4 / 上传 / 轮询]');
  const payload = Buffer.alloc(12, 7);

  await resetStorageState();
  const first = await storeImageWithConfig({ buffer: payload, ext: 'avif', mime: 'image/avif' }, cfg());
  ok('首次上传成功', first.ok && first.storage === 's3');
  ok('首次选中 A', first.backendId === 'a', first.message);
  ok('签名校验无错误', fake.stats.signatureErrors.length === 0, fake.stats.signatureErrors[0]);
  ok('落到了 bucket-a', fake.stats.puts.at(-1)?.bucket === 'bucket-a');

  const second = await storeImageWithConfig({ buffer: payload, ext: 'avif', mime: 'image/avif' }, cfg());
  ok('轮询第二次选中 B', second.ok && second.backendId === 'b', second.message);
  ok('落到了 bucket-b', fake.stats.puts.at(-1)?.bucket === 'bucket-b');

  const third = await storeImageWithConfig({ buffer: payload, ext: 'avif', mime: 'image/avif' }, cfg());
  ok('轮询第三次回到 A', third.ok && third.backendId === 'a', third.message);

  console.log('\n[配额跳过]');
  fake.buckets.clear();
  await resetStorageState();
  const quotaCfg = cfg({
    backends: [
      { ...backendA, id: 'qa', quotaBytes: 20 },
      { ...backendB, id: 'qb', quotaBytes: 1000 },
    ],
  });
  const q1 = await storeImageWithConfig({ buffer: payload, ext: 'bin' }, quotaCfg);
  const q2 = await storeImageWithConfig({ buffer: payload, ext: 'bin' }, quotaCfg);
  const q3 = await storeImageWithConfig({ buffer: payload, ext: 'bin' }, quotaCfg);
  // q1: A (12), q2: B (12), q3: start A → 12+12>20 跳过 → B
  ok('配额：第 1 次 A', q1.backendId === 'qa', q1.message);
  ok('配额：第 2 次 B', q2.backendId === 'qb', q2.message);
  ok('配额：A 超配额后自动换 B', q3.backendId === 'qb', q3.message);

  console.log('\n[服务端 507 切换]');
  await resetStorageState();
  fake.stats.failMode.set('bucket-a', 'full');
  fake.stats.puts.length = 0;
  const fullRes = await storeImageWithConfig(
    { buffer: payload, ext: 'avif', mime: 'image/avif' },
    cfg({ fallbackLocal: true }),
  );
  ok('A 返回 507 后切换到 B', fullRes.ok && fullRes.backendId === 'b' && !fullRes.fallback, fullRes.message);
  ok('尝试过 A 再 B', fake.stats.puts.map((p) => p.bucket).join(',') === 'bucket-a,bucket-b', fake.stats.puts.map((p) => p.bucket).join(','));
  const snap = await storageUsageSnapshot();
  ok('A 被标记冷却', (snap.backends.a?.fullUntil ?? 0) > Date.now());
  fake.stats.failMode.delete('bucket-a');

  const afterCool = await storeImageWithConfig({ buffer: payload, ext: 'avif', mime: 'image/avif' }, cfg());
  ok('冷却期内跳过 A 直接用 B', afterCool.ok && afterCool.backendId === 'b', afterCool.message);

  console.log('\n[配额全部用尽：本地回退 / 失败]');
  await resetStorageState();
  const smallCfg = cfg({
    fallbackLocal: false,
    backends: [
      { ...backendA, id: 'sa', quotaBytes: 4 },
      { ...backendB, id: 'sb', quotaBytes: 4 },
    ],
  });
  const exhausted = await storeImageWithConfig({ buffer: payload, ext: 'avif' }, smallCfg);
  ok('全部超配额且不回退 → 失败', !exhausted.ok, exhausted.message);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cosfan-storage-'));
  const oldCwd = process.cwd();
  process.chdir(tmpDir);
  await resetStorageState();
  try {
    const fallback = await storeImageWithConfig(
      { buffer: payload, ext: 'avif', mime: 'image/avif' },
      { ...smallCfg, fallbackLocal: true },
    );
    ok('全部超配额 → 回退本地', fallback.ok && fallback.storage === 'local' && fallback.url.startsWith('/uploads/'), fallback.message);
  } finally {
    await resetStorageState();
    process.chdir(oldCwd);
    await rm(tmpDir, { recursive: true, force: true });
  }

  console.log('\n[ListObjectsV2 校准]');
  await resetStorageState();
  fake.buckets.set('bucket-a', new Map([['uploads/2026/12/existing.avif', Buffer.alloc(12, 1)]]));
  fake.stats.lists.length = 0;
  const calibrated = await storeImageWithConfig(
    { buffer: payload, ext: 'avif' },
    cfg({
      backends: [
        { ...backendA, id: 'la', quotaBytes: 20 },
        { ...backendB, id: 'lb', quotaBytes: 1000 },
      ],
    }),
  );
  ok('已有 12B + 本次 12B > 20B → 跳过 A 用 B', calibrated.ok && calibrated.backendId === 'lb', calibrated.message);
  ok('确实调用了 ListObjectsV2', fake.stats.lists.some((l) => l.bucket === 'bucket-a' && l.prefix === 'uploads/'));
  const usage = await s3ListUsage(backendA);
  ok('s3ListUsage 统计字节数', usage.ok && usage.bytes === 12 && usage.objects === 1, JSON.stringify(usage));

  ok('全程签名无误', fake.stats.signatureErrors.length === 0, fake.stats.signatureErrors[0]);

  await resetStorageState();
  await fake.close();

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
