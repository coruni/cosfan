import type { APIRoute } from 'astro';
import { sitemapIndex, sitemapResponse, sitemapSections } from '@/lib/sitemap';

export const GET: APIRoute = async () =>
  sitemapResponse(sitemapIndex(await sitemapSections()));
