import {metric} from '../foode';
import { withLease } from '../cache/lease';
/**
 * 上传图片 / 缩略图的统一读取与响应。
 *
 * - 原图：流式返回（不再整文件读入再拷贝一份 Uint8Array），带 ETag / 304。
 * - 缩略图：`?w=480` 时按需用 sharp 生成 WebP 并落盘缓存到 uploads/.cache/thumbs/。
 *   后台媒体库 / 文章表单只显示 200px 左右的小卡片，直接加载 2560px 原图
 *   会让浏览器整张解码几十张大图，主线程卡顿；缩略图把解码量降到 1/20 以下。
 */
import type { APIContext } from 'astro';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { normalizeThumbWidth, type ThumbWidth } from './thumb-url';

const ROOT = path.resolve(process.cwd(), 'uploads');
const THUMB_ROOT = path.join(ROOT, '.cache', 'thumbs');

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** 可生成缩略图的位图格式（SVG / ico 直接回原图） */
const THUMBNABLE_EXT = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.tif',
  '.tiff',
  '.heic',
  '.heif',
]);

interface FileInfo {
  size: number;
  mtimeMs: number;
}

function resolveUploadPath(rel: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel || '');
  } catch {
    decoded = rel || '';
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) return null;
  const abs = path.resolve(ROOT, normalized);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  // 缓存目录不允许被当作原图直接访问
  if (abs === THUMB_ROOT || abs.startsWith(THUMB_ROOT + path.sep)) return null;
  return abs;
}

function etagOf(info: FileInfo): string {
  return `"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
}

function isNotModified(context: APIContext, etag: string): boolean {
  const ifNoneMatch = context.request.headers.get('if-none-match');
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(',')
    .map((tag) => tag.trim())
    .some((tag) => tag === etag || tag === `W/${etag}` || tag === '*');
}

function fileResponse(
  context: APIContext,
  abs: string,
  info: FileInfo,
  type: string,
  includeBody: boolean,
): Response {
  const etag = etagOf(info);
  const headers: Record<string, string> = {
    'Content-Type': type,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    ETag: etag,
    'Last-Modified': new Date(info.mtimeMs).toUTCString(),
  };
  if (isNotModified(context, etag)) {
    return new Response(null, { status: 304, headers });
  }
  headers['Content-Length'] = String(info.size);
  if (!includeBody) return new Response(null, { status: 200, headers });

  const stream = Readable.toWeb(createReadStream(abs)) as unknown as ReadableStream<Uint8Array>;
  return new Response(stream, { status: 200, headers });
}

// ---------------------------------------------------------------- 缩略图生成 / 缓存

const counts=new Map<string,number>();
function countThumbnail(label:string){
 if(!counts.size)setTimeout(()=>{
   for(const [key,n] of counts)void metric("image",key,n);
   counts.clear();
 },5000).unref();
 counts.set(label,(counts.get(label)??0)+1);
}

/** 同一张缩略图的并发请求合并成一个任务，避免首屏 24 张图重复跑 sharp */
const inflight = new Map<string, Promise<string | null>>();

/** sharp 并发上限：限制同时编码数量，避免首屏缩略图把服务器 CPU 打满 */
const MAX_THUMB_JOBS = 2;
let activeJobs = 0;
const jobWaiters: Array<() => void> = [];

async function withThumbSlot<T>(task: () => Promise<T>): Promise<T> {
  while (activeJobs >= MAX_THUMB_JOBS) {
    await new Promise<void>((resolve) => jobWaiters.push(resolve));
  }
  activeJobs += 1;
  try {
    return await task();
  } finally {
    activeJobs -= 1;
    jobWaiters.shift()?.();
  }
}

export function thumbCachePath(rel: string, width: number, format:"webp"|"avif"="webp"): string {
  const key = createHash('sha1').update(`${rel}:${width}`).digest('hex');
  return path.join(THUMB_ROOT, key.slice(0, 2), `${key}.${format}`);
}

async function fileInfoOf(abs: string): Promise<FileInfo | null> {
  try {
    const info = await stat(abs);
    if (!info.isFile() || info.size === 0) return null;
    return { size: info.size, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

async function buildThumb(
  abs: string,
  rel: string,
  width: ThumbWidth,
  sourceMtime: number,
  format:"webp"|"avif",
): Promise<string | null> {
  const dest = thumbCachePath(rel, width,format);
  const cached = await fileInfoOf(dest);
  // 原图被原地覆盖（如重新烘焙）后 mtime 更新，旧缩略图作废重生成
  if (cached && cached.mtimeMs >= sourceMtime) return dest;

  try {
    const sharp = (await import('sharp')).default;
    const input = await readFile(abs);
    const buffer = await withThumbSlot(() =>
      sharp(input, { animated: false })
        .rotate()
        .resize({ width, withoutEnlargement: true })
        .toFormat(format,{quality:format==="avif"?50:72,effort:4})
        .toBuffer(),
    );
    await mkdir(path.dirname(dest), { recursive: true });
    const temp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, buffer);
    await rename(temp, dest);
    return dest;
  } catch (error) {
    console.warn('[uploads] 生成缩略图失败', rel, error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * 读取并返回一张上传图片；带 w 且可缩略时返回缓存的缩略图。
 * 路径非法 / 文件不存在返回 null 由调用方决定 404。
 */
export async function serveUpload(
  context: APIContext,
  relOrSrc: string,
  options: { width?: number | string | null; includeBody: boolean },
): Promise<Response | null> {
  // 兼容 /api/thumb?src=/uploads/xxx 与 /uploads/xxx 两种传参
  const rel = relOrSrc.replace(/^\/?uploads\//, '');
  const abs = resolveUploadPath(rel);
  if (!abs) return null;

  const info = await fileInfoOf(abs);
  if (!info) return null;

  const ext = path.extname(abs).toLowerCase();
  const width = normalizeThumbWidth(options.width);

  if (width && THUMBNABLE_EXT.has(ext)) {
    const relKey = path.relative(ROOT, abs).replace(/\\/g, '/');
    const format=context.url.searchParams.get("format")==="avif"?"avif":"webp";
    const key = `${abs}:${width}:${format}`;
    const existing = thumbCachePath(relKey,width,format);
    const existingInfo = await fileInfoOf(existing);
    if (existingInfo && existingInfo.mtimeMs >= info.mtimeMs) {
      if(options.includeBody)countThumbnail("hit");
      return fileResponse(context, existing, existingInfo, "image/"+format, options.includeBody);
    }
    let task = inflight.get(key);
    if (!task) {
      task = withLease('thumb:' + relKey + ':' + width+format, () => buildThumb(abs,relKey,width,info.mtimeMs,format));
      inflight.set(key, task);
      void task.finally(() => {
        if (inflight.get(key) === task) inflight.delete(key);
      });
    }
    const dest = await task;
    if (dest) {
      const destInfo = await fileInfoOf(dest);
      if (destInfo) {
        if(options.includeBody)countThumbnail("generated");
        return fileResponse(context, dest, destInfo, "image/"+format, options.includeBody);
      }
    }
    if(options.includeBody) countThumbnail("error");
    // 生成失败回退原图，保证 200 可看
  }

  return fileResponse(
    context,
    abs,
    info,
    MIME[ext] ?? 'application/octet-stream',
    options.includeBody,
  );
}
