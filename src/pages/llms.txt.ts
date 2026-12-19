import type { APIRoute } from 'astro';
import { absoluteUrl } from '@/lib/seo';
import { publicDirectoryPages } from '@/lib/sitemap';

export const GET: APIRoute = async () => {
  const pages = await publicDirectoryPages();
  const lines = [
    '# CosFan',
    '',
    '> Cosplay 图集目录。公开页面按 Coser、作品和角色组织，提供中文和英文界面。',
    '',
    '## 公开索引',
    '',
    `- [站点地图](${absoluteUrl('/sitemap.xml')}): 机器可读的公开页面和语言版本索引。`,
    ...pages.map(({ path, name, description }) => `- [${name}](${absoluteUrl(path)}): ${description}。`),
  ];
  return new Response(lines.join('\n') + '\n', {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=120' },
  });
};
