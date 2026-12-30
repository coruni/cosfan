/**
 * 极简 S3 客户端：AWS Signature V4 + PUT / ListObjectsV2。
 *
 * 不引入 @aws-sdk/client-s3，避免为两个接口拖进几十个依赖；
 * 只支持上传对象与统计桶内用量（配额轮询需要）。
 * 兼容 AWS S3、Cloudflare R2、MinIO、Backblaze B2 等 S3 兼容服务。
 */
import { createHash, createHmac } from 'node:crypto';
import type { S3BackendConfig } from './config';

export interface S3PutResult {
  ok: boolean;
  status?: number;
  message?: string;
  /** 服务端明确表示配额/空间不足，调用方应把该后端标记为已满并切换 */
  full?: boolean;
}

export interface S3UsageResult {
  ok: boolean;
  bytes: number;
  objects: number;
  message?: string;
}

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

/** RFC3986 编码是 SigV4 的要求，encodeURIComponent 漏掉 !'()* */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeKeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function endpointUrl(backend: S3BackendConfig): URL {
  const raw = backend.endpoint.includes('://') ? backend.endpoint : `https://${backend.endpoint}`;
  return new URL(raw);
}

function basePathOf(endpoint: URL): string {
  const trimmed = endpoint.pathname.replace(/\/+$/, '');
  return trimmed === '/' ? '' : trimmed;
}

/**
 * 拼出对象（或桶根，key 为空时）的 URL 与 canonical URI。
 * 上传、公开 URL 推导、ListObjectsV2 共用同一套路径规则。
 */
export function buildObjectTarget(
  backend: S3BackendConfig,
  key: string,
): { protocol: string; host: string; path: string; url: string } {
  const endpoint = endpointUrl(backend);
  const basePath = basePathOf(endpoint);
  const encodedKey = encodeKeyPath(key.replace(/^\/+/, ''));
  if (backend.forcePathStyle) {
    const bucketPart = `/${encodeRfc3986(backend.bucket)}`;
    const path = `${basePath}${bucketPart}${encodedKey ? `/${encodedKey}` : ''}` || '/';
    return {
      protocol: endpoint.protocol,
      host: endpoint.host,
      path,
      url: `${endpoint.protocol}//${endpoint.host}${path}`,
    };
  }
  const host = `${backend.bucket}.${endpoint.host}`;
  const path = `${basePath}/${encodedKey}`.replace(/\/{2,}/g, '/') || '/';
  return {
    protocol: endpoint.protocol,
    host,
    path,
    url: `${endpoint.protocol}//${host}${path}`,
  };
}

/** 上传后对外可访问的 URL：优先 public_base，否则按 endpoint/bucket 推导。 */
export function s3PublicUrl(backend: S3BackendConfig, key: string): string {
  const cleanKey = key.replace(/^\/+/, '');
  if (backend.publicBase) return `${backend.publicBase}/${cleanKey}`;
  return buildObjectTarget(backend, cleanKey).url;
}

interface SignedRequestInit {
  method: string;
  key: string;
  query?: Array<[string, string]>;
  body?: Buffer;
  contentType?: string;
}

interface SignedRequest {
  url: string;
  headers: Record<string, string>;
}

function canonicalQueryString(query: Array<[string, string]>): string {
  return query
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function signRequest(backend: S3BackendConfig, init: SignedRequestInit): SignedRequest {
  const target = buildObjectTarget(backend, init.key);
  const query = canonicalQueryString(init.query ?? []);
  const url = query ? `${target.url}?${query}` : target.url;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const region = backend.region || 'us-east-1';
  const service = 's3';
  const body = init.body ?? Buffer.alloc(0);
  const payloadHash = body.length === 0 ? EMPTY_SHA256 : sha256Hex(body);

  const headers: Record<string, string> = {
    host: target.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (init.contentType) headers['content-type'] = init.contentType;
  if (backend.sessionToken) headers['x-amz-security-token'] = backend.sessionToken;
  if (backend.acl && init.method.toUpperCase() === 'PUT') headers['x-amz-acl'] = backend.acl;

  const sortedNames = Object.keys(headers)
    .map((name) => name.toLowerCase())
    .sort();
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    normalized[name.toLowerCase()] = value.trim().replace(/\s+/g, ' ');
  }
  const canonicalHeaders = sortedNames
    .map((name) => `${name}:${normalized[name] ?? ''}\n`)
    .join('');
  const signedHeaders = sortedNames.join(';');

  const canonicalRequest = [
    init.method.toUpperCase(),
    target.path || '/',
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmac(`AWS4${backend.secretKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = `AWS4-HMAC-SHA256 Credential=${backend.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = { ...headers, Authorization: authorization };
  // 让 fetch 自己设置 Host（必须与签名里的 host 一致）
  delete outHeaders.host;
  return { url, headers: outHeaders };
}

/** 服务端返回的响应体是否表示配额/空间不足 */
export function isQuotaError(status: number, bodyText: string): boolean {
  if (status === 507) return true;
  if (status !== 400 && status !== 403 && status !== 413 && status !== 409) return false;
  const text = bodyText.toLowerCase();
  return /(quota|storage.?full|insufficient.?storage|no space|disk.?full|space.?exceeded|buckets?.*full|xminio.*full)/i.test(
    text,
  );
}

export async function s3DeleteObject(backend: S3BackendConfig, key: string) {
  const { url, headers } = signRequest(backend, { method: 'DELETE', key });
  const response = await fetch(url, {
    method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok && response.status !== 404) throw new Error(`S3 DELETE: ${response.status}`);
}

export async function s3PutObject(
  backend: S3BackendConfig,
  key: string,
  body: Buffer,
  contentType: string,
): Promise<S3PutResult> {
  let signed: SignedRequest;
  try {
    signed = signRequest(backend, {
      method: 'PUT',
      key,
      body,
      contentType,
    });
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }

  try {
    const response = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(backend.timeoutMs),
    });
    if (response.ok) return { ok: true, status: response.status };
    const text = (await response.text().catch(() => '')).slice(0, 800);
    return {
      ok: false,
      status: response.status,
      message: `S3 返回 HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
      full: isQuotaError(response.status, text),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function xmlDecode(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** 统计某个前缀下已有对象的字节数（ListObjectsV2 分页）。 */
export async function s3ListUsage(backend: S3BackendConfig): Promise<S3UsageResult> {
  let bytes = 0;
  let objects = 0;
  let token = '';
  const maxPages = 100;

  for (let page = 0; page < maxPages; page += 1) {
    const query: Array<[string, string]> = [['list-type', '2']];
    if (backend.prefix) query.push(['prefix', `${backend.prefix}/`]);
    if (token) query.push(['continuation-token', token]);

    const signed = signRequest(backend, { method: 'GET', key: '', query });
    try {
      const response = await fetch(signed.url, {
        method: 'GET',
        headers: signed.headers,
        signal: AbortSignal.timeout(backend.timeoutMs),
      });
      const text = await response.text();
      if (!response.ok) {
        const hint = isQuotaError(response.status, text) ? '（配额不足）' : '';
        return {
          ok: false,
          bytes: 0,
          objects: 0,
          message: `ListObjectsV2 HTTP ${response.status}${hint}`,
        };
      }
      const blocks = text.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
      for (const block of blocks) {
        const sizeMatch = block.match(/<Size>(\d+)<\/Size>/);
        if (sizeMatch) bytes += Number(sizeMatch[1]) || 0;
        objects += 1;
      }
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text);
      const next = text.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
      if (!truncated || !next) return { ok: true, bytes, objects };
      token = xmlDecode(next[1]);
    } catch (error) {
      return {
        ok: false,
        bytes: 0,
        objects: 0,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return { ok: true, bytes, objects };
}
