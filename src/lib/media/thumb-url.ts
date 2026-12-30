/**
 * 图片缩略图地址工具（纯函数，前后端共用）。
 *
 * 后台上传的图片统一压成 2560px 原图，直接塞进 200px 左右的网格卡片里，
 * 浏览器需要把每张 2560px 大图整张解码再缩小，几十张就会卡住主线程。
 * 这里统一改走 `/api/thumb?src=/uploads/...&w=480`，由服务端按需生成并磁盘缓存小尺寸 WebP。
 *
 * 单独走 /api/thumb 而不是给 /uploads/... 加 ?w=：开发模式下 Vite 会静态命中
 * /uploads 原图，查询参数会被忽略。仅改写站内 `/uploads/*` 地址；
 * 远程地址（S3 / 外链）没有本地文件可处理，原样返回。
 */

/** 允许的缩略图宽度（避免任意 w 参数生成大量缓存文件） */
export const THUMB_WIDTHS = [240, 320, 480, 640, 960] as const;
export type ThumbWidth = (typeof THUMB_WIDTHS)[number];

/** 把任意正整数宽度归一到最接近的允许档位（向上取，保证清晰度） */
export function normalizeThumbWidth(raw: unknown): ThumbWidth | null {
  const width = Number(raw);
  if (!Number.isFinite(width) || width <= 0) return null;
  for (const candidate of THUMB_WIDTHS) {
    if (width <= candidate) return candidate;
  }
  return THUMB_WIDTHS[THUMB_WIDTHS.length - 1];
}

/** 给站内 /uploads/* 地址生成缩略图地址；其它地址原样返回 */
export function thumbUrl(url: string | null | undefined, width: ThumbWidth = 480): string {
  if (!url) return '';
  if (!url.startsWith('/uploads/')) return url;

  const hashIndex = url.indexOf('#');
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? url.slice(0, hashIndex) : url;

  const queryIndex = withoutHash.indexOf('?');
  const pathname = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const sourceParams = new URLSearchParams(queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '');
  sourceParams.delete('w');

  const params = new URLSearchParams();
  params.set('src', pathname);
  for (const [key, value] of sourceParams) params.append(key, value);
  params.set('w', String(normalizeThumbWidth(width) ?? width));
  const cdn=import.meta.env?.PUBLIC_THUMB_CDN;
  const origin=typeof cdn==="string" && /^https:\/\/[a-z0-9.-]+$/i.test(cdn)&&!sourceParams.size?cdn:"";
  return `${origin}/api/thumb?${params.toString()}${hash}`;
}
