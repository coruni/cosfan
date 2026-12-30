import {metric} from '@/lib/foode';
import type { APIRoute } from 'astro';
import { getSession } from '@/lib/auth/context';
import { env } from '@/lib/env';
import { confirmVisit } from '@/lib/visit-filter';
import { recordPageVisit } from '@/lib/site-stats';
import { recordArticleView } from '@/lib/api/endpoints';

export const prerender = false;

export const POST: APIRoute = async context => {
  const { request, cookies } = context;
  const empty = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  const ticket = request.headers.get('x-visit-ticket');
  const site = request.headers.get('sec-fetch-site');
  const device = cookies.get(env.cookie.device)?.value;
  if (!device || !ticket || (site && site !== 'same-origin')) return empty;
  const session = await getSession(context);
  const visit = await confirmVisit(ticket, request, device, session.user?.id ?? null, context.clientAddress);
  if (visit) {
    await recordPageVisit(device);
    if(visit.term) {await metric("search",visit.term); if(visit.empty) await metric("empty",visit.term)}
    if (visit.articleId) await recordArticleView(visit.articleId, session.auth);
  }
  return empty;
};
