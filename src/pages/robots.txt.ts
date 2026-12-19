import type { APIRoute } from 'astro';
import { absoluteUrl } from '@/lib/seo';

const rules = `# cosfan robots
# 说明：
# - /nsfw 与含成人内容的下载页一律禁止抓取，配合页面 meta noindex，
#   避免搜索引擎把本站整体判定为成人站点（SafeSearch / rating）。
# - 后台、接口、账号类页面无收录价值，直接屏蔽，节省抓取配额。

User-agent: *
Allow: /

Disallow: /dashboard
Disallow: /api/
Disallow: /login
Disallow: /register
Disallow: /profile
Disallow: /settings
Disallow: /search
Disallow: /nsfw
Disallow: /download/

Disallow: /en/dashboard
Disallow: /en/login
Disallow: /en/register
Disallow: /en/profile
Disallow: /en/settings
Disallow: /en/search
Disallow: /en/nsfw
Disallow: /en/download/

# 图片爬虫：成人分区同样禁止
User-agent: Googlebot-Image
Disallow: /nsfw
Disallow: /en/nsfw
Disallow: /download/
Disallow: /en/download/

User-agent: Baiduspider
Disallow: /dashboard
Disallow: /api/
Disallow: /nsfw
Disallow: /en/nsfw
Disallow: /download/
Disallow: /en/download/
Disallow: /profile
Disallow: /settings
Disallow: /login
Disallow: /register`;

export const GET: APIRoute = () => new Response(
  `${rules}\n\nSitemap: ${absoluteUrl('/sitemap.xml')}\n`,
  { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=120' } },
);
