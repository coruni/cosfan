import type { APIRoute } from 'astro';
import { absoluteUrl } from '@/lib/seo';

const rules = `# cosfan robots
# 后台、账号、站内搜索及下载路径限制抓取。文章是否可索引由页面声明。

User-agent: *
Allow: /

Disallow: /dashboard
Disallow: /api/
Disallow: /login
Disallow: /register
Disallow: /forgot-password
Disallow: /profile
Disallow: /settings
Disallow: /search
Disallow: /nsfw
Disallow: /download/

Disallow: /en/dashboard
Disallow: /en/login
Disallow: /en/register
Disallow: /en/forgot-password
Disallow: /en/profile
Disallow: /en/settings
Disallow: /en/search
Disallow: /en/nsfw
Disallow: /en/download/`;

export const GET: APIRoute = () => new Response(
  `${rules}\n\nSitemap: ${absoluteUrl('/sitemap.xml')}\n`,
  { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=120' } },
);
