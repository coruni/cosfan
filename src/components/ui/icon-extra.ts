/**
 * 补充图标：gen-icons.mjs 生成之后新增、但生成器尚未覆盖的图标。
 * 结构同 icon-data.ts，由 Icon.astro 与本表合并使用。
 * 来源：Lucide（ISC License），仅内联 SVG 路径，无运行时依赖。
 */
export const ICON_EXTRA = {
  home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  'rotate-cw': '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  'user-round': '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  'panel-left': '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
} as const;

export type IconExtraName = keyof typeof ICON_EXTRA;
