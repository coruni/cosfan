import type { APIRoute } from 'astro';
import { sitemapPaths, sitemapResponse, sitemapUrlset } from '@/lib/sitemap';

export const GET: APIRoute = async ({ params }) => {
  const paths = await sitemapPaths(params.section ?? '');
  return paths ? sitemapResponse(sitemapUrlset(paths)) : new Response(null, { status: 404 });
};
