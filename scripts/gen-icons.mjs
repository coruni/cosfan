/**
 * 从 lucide 图标数据生成原生 Astro 图标映射表。
 * 产物：src/components/ui/icon-data.ts（纯字符串，无运行时依赖）
 * 用法：node scripts/gen-icons.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ICONS = [
  'arrow-left', 'arrow-right', 'arrow-up-right', 'ban', 'bell', 'bookmark', 'calendar-days',
  'camera', 'check', 'check-circle', 'circle-check', 'chevron-down', 'chevron-left',
  'chevron-right', 'chevrons-up-down', 'clock', 'coins', 'copy', 'credit-card', 'crown',
  'download', 'edit', 'external-link', 'eye', 'eye-off', 'file-text', 'filter', 'flame',
  'gift', 'globe', 'grid-3x3', 'heart', 'image', 'info', 'key', 'layers', 'layout-dashboard',
  'library', 'list', 'loader-circle', 'lock', 'mail', 'megaphone', 'menu', 'message-circle',
  'message-square', 'monitor', 'moon', 'more-horizontal', 'more-vertical', 'octagon-x',
  'package', 'pencil', 'percent', 'phone', 'play', 'plus', 'power', 'refresh-cw', 'rotate-ccw',
  'save', 'search', 'send', 'settings', 'shield', 'shield-check', 'shopping-cart', 'sliders-horizontal',
  'smartphone', 'sparkles', 'star', 'sun', 'tag', 'trash-2', 'triangle-alert', 'trophy',
  'upload', 'user', 'user-plus', 'users', 'wallet', 'x', 'zap', 'link', 'logout',
  'log-out', 'chevron-first', 'chevron-last', 'plus-circle', 'circle-alert', 'external',
];

const DIR = path.resolve('node_modules/lucide-react/dist/esm/icons');

/** 解析 .mjs 文件中的 __iconData.node */
function parseNode(file) {
  let code = fs.readFileSync(file, 'utf8');
  // 处理 re-export：export { default } from './house.mjs';
  const re = code.match(/from '\.\/([a-z0-9-]+)\.mjs'/);
  if (re) return parseNode(path.join(DIR, `${re[1]}.mjs`));

  const start = code.indexOf('node: ');
  if (start === -1) return null;
  let i = code.indexOf('[', start);
  let depth = 0;
  let end = -1;
  for (let j = i; j < code.length; j++) {
    if (code[j] === '[') depth++;
    else if (code[j] === ']') {
      depth--;
      if (depth === 0) { end = j + 1; break; }
    }
  }
  if (end === -1) return null;
  const literal = code.slice(i, end);
  // 使用 JSON5 风格安全求值
  const node = Function(`"use strict"; return (${literal});`)();
  return node;
}

const ATTR_MAP = {
  d: 'd', cx: 'cx', cy: 'cy', r: 'r', x: 'x', y: 'y', x1: 'x1', x2: 'x2', y1: 'y1', y2: 'y2',
  width: 'width', height: 'height', rx: 'rx', ry: 'ry', points: 'points',
  transform: 'transform', fill: 'fill', 'stroke-width': 'stroke-width',
  'stroke-linecap': 'stroke-linecap', 'stroke-linejoin': 'stroke-linejoin',
};

function toSvg(node) {
  return node
    .map(([tag, attrs]) => {
      const a = Object.entries(attrs || {})
        .filter(([k]) => ATTR_MAP[k] !== undefined)
        .map(([k, v]) => `${k}="${String(v).replace(/"/g, '&quot;')}"`)
        .join(' ');
      return `<${tag}${a ? ' ' + a : ''}/>`;
    })
    .join('');
}

const out = {};
for (const name of ICONS) {
  const f = path.join(DIR, `${name}.mjs`);
  if (!fs.existsSync(f)) { console.warn('missing icon:', name); continue; }
  const node = parseNode(f);
  if (!node) { console.warn('unparsed icon:', name); continue; }
  out[name] = toSvg(node);
}

const body = `// 本文件由 scripts/gen-icons.mjs 生成，请勿手动修改。
// 图标来源：Lucide（ISC License）—— 仅提取 SVG 路径，运行时零依赖。
export const ICON_PATHS = ${JSON.stringify(out, null, 2)} as const;

export type IconName = keyof typeof ICON_PATHS;
`;

fs.mkdirSync('src/components/ui', { recursive: true });
fs.writeFileSync('src/components/ui/icon-data.ts', body);
console.log(`generated ${Object.keys(out).length} icons -> src/components/ui/icon-data.ts`);
