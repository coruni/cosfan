/**
 * 部署产物自检：确认 dist/server/entry.mjs 的 manifest 与当前 astro 运行时匹配。
 *
 * 用法：npm run verify:dist
 *      node scripts/verify-dist.mjs [dist目录]   # 校验任意产物目录，如 release-standalone/dist
 *
 * 背景：astro 7.5.1 在读取 manifest 时会调用 createPortableEntryModules(entryModules)。
 * 若 dist 是用更早版本的 astro 构建的（manifest 里没有 entryModules 字段），
 * 运行时会在启动瞬间抛：
 *   TypeError: Cannot create proxy with a non-object as target or handler
 * 本脚本能在部署前静态发现这种"构建产物与运行时错配"，避免容器反复重启。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 默认校验项目根 dist；也可传入其它产物目录（如 release-standalone/dist）
const DIST_DIR = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist'));
const ENTRY = path.join(DIST_DIR, 'server', 'entry.mjs');

/** 取 manifest 顶层字段（dist 里是构建期静态注入的 JSON 字面量） */
function readManifestFields() {
  if (!existsSync(ENTRY)) return null;
  const src = readFileSync(ENTRY, 'utf8');
  const marker = 'deserializeManifest(';
  // 取最后一次出现 —— 那是调用点，前面的是函数定义
  let idx = -1;
  let found = [];
  while ((idx = src.indexOf(marker, idx + 1)) !== -1) found.push(idx);
  if (found.length === 0) return null;

  const start = found[found.length - 1] + marker.length;
  let depth = 0;
  let end = -1;
  for (let k = start; k < src.length; k += 1) {
    const ch = src[k];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end = k + 1;
        break;
      }
    }
  }
  if (end === -1) return null;
  try {
    return JSON.parse(src.slice(start, end));
  } catch {
    return null;
  }
}

function fail(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

console.log('[verify] 检查 dist 与 astro 运行时的一致性…');
console.log(`[verify] 产物目录：${DIST_DIR}`);

if (!existsSync(ENTRY)) {
  fail('未找到 dist/server/entry.mjs —— 请先执行 npm run build');
}

const manifest = readManifestFields();
if (!manifest) {
  // 特判：astro 构建分两步写 entry.mjs —— 先落带占位符的文件，再注入 manifest。
  // 若在两步之间被打包（复制了半成品），产物里会残留 @@ASTRO_MANIFEST_REPLACE@@。
  const raw = existsSync(ENTRY) ? readFileSync(ENTRY, 'utf8') : '';
  if (raw.includes('@@ASTRO_MANIFEST_REPLACE@@')) {
    console.error(
      '\n❌ dist/server/entry.mjs 里的 manifest 仍是未注入的占位符 ' +
        '@@ASTRO_MANIFEST_REPLACE@@。\n' +
        '   说明这份产物是 astro 构建写到一半时被打包/复制的半成品，启动必然崩溃：\n' +
        '   TypeError: Cannot create proxy with a non-object as target or handler\n',
    );
    console.error('   修复：rm -rf dist && npm run build && npm run verify:dist\n');
    process.exit(1);
  }
  fail('无法从 dist/server/entry.mjs 解析 manifest —— 产物可能已损坏，请重新 npm run build');
}

// 当前 astro 运行时是否要求 entryModules
let runtimeNeedsEntryModules = false;
try {
  const runtimeManifest = await import(
    path.join(ROOT, 'node_modules', 'astro', 'dist', 'core', 'app', 'manifest.js')
  );
  runtimeNeedsEntryModules = typeof runtimeManifest.deserializeManifest === 'function';
} catch {
  // astro 未安装时无法判定，只校验 dist 自身
}

// astro 7.5.1 起 manifest 必须带 entryModules，否则运行时 new Proxy(undefined) 崩溃
const hasEntryModules = manifest.entryModules && typeof manifest.entryModules === 'object';
const entryCount = hasEntryModules ? Object.keys(manifest.entryModules).length : 0;

console.log(`[verify] manifest 字段数：${Object.keys(manifest).length}`);
console.log(`[verify] entryModules：${hasEntryModules ? `${entryCount} 条` : '缺失'}`);

if (!hasEntryModules || entryCount === 0) {
  console.error(
    '\n❌ dist 缺少 entryModules 字段，与当前 astro 运行时（7.5.1+）不兼容。\n' +
      '   运行时启动会抛：TypeError: Cannot create proxy with a non-object as target or handler\n' +
      '   这说明 dist 是用旧版 astro 构建的旧产物。\n',
  );
  console.error('   修复：rm -rf dist && npm run build && npm run verify:dist\n');
  process.exit(1);
}

// 顺带检查静态资源是否齐全
const clientDir = path.join(DIST_DIR, 'client');
if (!existsSync(clientDir)) {
  fail('缺少 dist/client 目录 —— 静态资源未生成，请重新 npm run build');
}

console.log('\n✅ dist 与当前运行时匹配，可以启动。');
