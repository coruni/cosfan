// @ts-check
import { defineConfig } from 'astro/config';
import node from '@astrojs/node';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// https://astro.build/config
export default defineConfig({
  site: process.env.PUBLIC_SITE_URL || 'http://localhost:4321',

  // 全栈：Node standalone 常驻服务（对接 Prisma / Redis）
  adapter: node({ mode: 'standalone' }),
  output: 'server',

  build: {
    inlineStylesheets: 'auto',
  },

  vite: {
    plugins: [tailwindcss()],
    // 避免向上层目录探测到遗留的 PostCSS 配置（Tailwind 4 走 Vite 插件）
    css: {
      postcss: { plugins: [] },
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
  },
});
