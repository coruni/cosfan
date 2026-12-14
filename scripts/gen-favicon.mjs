/**
 * 从 public/logo.png 生成站点完整图标集。
 *
 * 产物（写入 public/）：
 *   favicon.ico        多尺寸 16/32/48（浏览器标签）
 *   favicon-16.png     16x16
 *   favicon-32.png     32x32
 *   favicon.svg        内嵌优化后 logo 的矢量容器（现代浏览器）
 *   apple-touch-icon.png  180x180（iOS 主屏）
 *   icon-192.png       192x192（PWA / Organization JSON-LD）
 *   icon-512.png       512x512（PWA）
 *   og-image.png       1200x630（社交分享图，seo.ts fallback）
 *
 * logo 主体为紫色（采样约 #8278fb），故需要衬底的场景（iOS 图标 / og 图）
 * 统一用深紫黑背景，避免紫_on_紫导致剪影消融。
 * 用法：npm run gen:favicon
 */
import sharp from 'sharp';
import { writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const SRC = path.join(PUBLIC, 'logo.png');

async function main() {
  const src = readFileSync(SRC);
  const meta = await sharp(src).metadata();
  if (!meta.hasAlpha) throw new Error('logo.png 需为透明背景 PNG');
  console.log(`源图: ${meta.width}x${meta.height}, alpha ✓`);

  // 1) favicon.ico —— 多尺寸，透明底
  const icoSizes = [16, 24, 32, 48];
  const icoPages = await Promise.all(
    icoSizes.map((s) =>
      sharp(src)
        .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer(),
    ),
  );
  writeFileSync(path.join(PUBLIC, 'favicon.ico'), await toIco(icoPages, icoSizes));
  console.log('✓ favicon.ico (16/24/32/48)');

  // 2) 单尺寸 favicon PNG
  for (const s of [16, 32]) {
    await sharp(src)
      .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(path.join(PUBLIC, `favicon-${s}.png`));
  }
  console.log('✓ favicon-16.png / favicon-32.png');

  // 3) apple-touch-icon 180x180（iOS 会自动加圆角）
  //    logo 主体即紫色，故用深色底衬托，避免同色消融
  await sharp(src)
    .resize(180, 180, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .flatten({ background: '#1b1636' })
    .png()
    .toFile(path.join(PUBLIC, 'apple-touch-icon.png'));
  console.log('✓ apple-touch-icon.png (180x180, 深色底衬托)');

  // 4) PWA 图标 192 / 512（透明底）
  for (const s of [192, 512]) {
    await sharp(src)
      .resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(path.join(PUBLIC, `icon-${s}.png`));
  }
  console.log('✓ icon-192.png / icon-512.png');

  // 5) favicon.svg —— 内嵌压缩后的 logo（128px webp 体积最小），保持透明
  const tiny = await sharp(src)
    .resize(128, 128, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 88, lossless: false })
    .toBuffer();
  const b64 = tiny.toString('base64');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" width="128" height="128">
  <image href="data:image/webp;base64,${b64}" x="0" y="0" width="128" height="128"/>
</svg>
`;
  writeFileSync(path.join(PUBLIC, 'favicon.svg'), svg);
  console.log(`✓ favicon.svg (内嵌 webp, ${(Buffer.byteLength(svg) / 1024).toFixed(1)} KB)`);

  // 6) og-image.png 1200x630 —— 品牌色渐变背景 + 居中 logo
  const logoOg = await sharp(src)
    .resize(420, 420, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .toBuffer();
  const ogSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1b1636"/>
      <stop offset="100%" stop-color="#2e2560"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)"/>
  <circle cx="160" cy="120" r="220" fill="#8278fb" opacity="0.16"/>
  <circle cx="1060" cy="540" r="260" fill="#8278fb" opacity="0.12"/>
</svg>`;
  await sharp(Buffer.from(ogSvg))
    .composite([{ input: logoOg, left: (1200 - 420) / 2, top: (630 - 420) / 2 }])
    .png()
    .toFile(path.join(PUBLIC, 'og-image.png'));
  console.log('✓ og-image.png (1200x630)');

  console.log('\n全部图标已生成到 public/');
}

/** 把多张 PNG buffer 打包成一个 ICO（ICO 目录 + PNG 数据）。 */
async function toIco(pages, sizes) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pages.length, 4);
  let offset = 6 + 16 * pages.length;
  const dirs = [];
  for (let i = 0; i < pages.length; i++) {
    const d = Buffer.alloc(16);
    const s = sizes[i];
    d.writeUInt8(s >= 256 ? 0 : s, 0); // width
    d.writeUInt8(s >= 256 ? 0 : s, 1); // height
    d.writeUInt8(0, 2); // palette
    d.writeUInt8(0, 3); // reserved
    d.writeUInt16LE(1, 4); // color planes
    d.writeUInt16LE(32, 6); // bpp
    d.writeUInt32LE(pages[i].length, 8);
    d.writeUInt32LE(offset, 12);
    dirs.push(d);
    offset += pages[i].length;
  }
  return Buffer.concat([header, ...dirs, ...pages]);
}

main().catch((err) => {
  console.error('图标生成失败:', err.message);
  process.exit(1);
});
