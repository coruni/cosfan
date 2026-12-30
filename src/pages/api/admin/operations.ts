import type { APIRoute } from 'astro';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { cached } from '@/lib/cache';
import { operations } from '@/lib/ops';

export const prerender = false;

export const GET: APIRoute = async context => {
  const headers = { 'Cache-Control': 'private, no-store' };
  const session = await getSession(context);
  if (!isAdmin(session.user)) return new Response(null, { status: 403, headers });

  try {
    const rows = await cached('stats:operations:v1', 60, operations);
    return Response.json(rows, { headers });
  } catch (error) {
    console.warn('[dashboard] Operations unavailable', error instanceof Error ? error.name : 'unknown');
    return new Response(null, { status: 503, headers });
  }
};
