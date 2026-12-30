import { createHash, randomUUID } from 'node:crypto';
import { isBot } from 'isbot';
import { cacheGet, cacheSet, getCache } from './cache';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const ticketTTL = 600;

function isAutomated(request: Request, native = false) {
  const headers = request.headers;
  if(headers.has('x-foode-prefetch')) return true;
  const agent = headers.get('user-agent')?.trim();
  if (!agent || agent.length > 1024) return true;
  if (['purpose', 'sec-purpose', 'x-purpose', 'x-moz'].some(name =>
    /prefetch|prerender|preview/i.test(headers.get(name) ?? ''))) return true;
  // Android React Native uses OkHttp, which isBot categorizes as an HTTP library.
  if (native && /^okhttp\/[\d.]+$/i.test(agent)) return false;
  return isBot(agent) || /headless|lighthouse|phantomjs|playwright|puppeteer|selenium/i.test(agent);
}

export function isPageVisit(request: Request, path: string) {
  if (request.method !== 'GET' || isAutomated(request)) return false;
  if (!/^\/(?:$|discover|search|vip|privacy-policy|user-agreement|(?:cosers|parody)(?:\/[1-9]\d*)?|article\/[1-9]\d*)\/?$/.test(path)) return false;
  const dest = request.headers.get('sec-fetch-dest');
  const mode = request.headers.get('sec-fetch-mode');
  const accept = request.headers.get('accept');
  return (!dest || dest === 'document') && (!mode || mode === 'navigate') &&
    (!accept || /text\/html|application\/xhtml\+xml|\*\/\*/i.test(accept));
}

export function newVisitTicket() {
  return randomUUID();
}

type Visit = { term?:string; empty?:boolean; page: string; articleId?: number; userId: number | null; issued: number };

function ticketKey(ticket: string, device: string, request: Request) {
  return 'visits:pending:' + digest(JSON.stringify([ticket, device, request.headers.get('user-agent')]));
}

// Register only after the page has rendered successfully. Never trust a client-supplied article ID.
export async function registerVisit(ticket: string, request: Request, route: string, device: string, userId: number | null, empty?:boolean) {
  const articleId = route.startsWith('/article/') ? Number(route.slice(9)) : undefined;
  if (articleId !== undefined && !Number.isSafeInteger(articleId)) return;
  const params = new URL(request.url).searchParams;
  const filters = articleId ? [] : ['page', 'q', 'sort', 'characterId'].map(name => params.get(name));
  const page = articleId ? 'article:' + articleId : digest(JSON.stringify([route, filters]));
  const q=route==="/search"?(params.get("q")||"").trim().toLowerCase():"";
  const term=/^[\p{L}\p{N} _-]{2,36}$/u.test(q)&&!/[0-9]{6}/.test(q)?q:undefined;
  await cacheSet(ticketKey(ticket, device, request), { ...(term?{term,empty}:{}), page, articleId, userId, issued: Date.now() }, ticketTTL);
}

async function allowCount(actor: string, page: string, network?: string) {
  const cache = await getCache();
  const key = 'visits:count:' + digest(actor);
  if (await cache.incr(key + ':minute', 60) > 40) return false;
  if (await cache.incr(key + ':' + page, 30) !== 1) return false;
  // Bound anonymous cookie churn without storing raw addresses or grouping signed-in users.
  if (network && await cache.incr('visits:burst:' + digest(network), 60) > 90) return false;
  return true;
}

export async function confirmVisit(ticket: string, request: Request, device: string, userId: number | null, ip: string) {
  if (!/^[a-f0-9-]{36}$/.test(ticket) || !device || device.length > 128 || isAutomated(request)) return null;
  const key = ticketKey(ticket, device, request);
  const visit = await cacheGet<Visit>(key);
  if (!visit || visit.userId !== userId || Date.now() - visit.issued < 1500) return null;
  try {
    const cache = await getCache();
    if (await cache.incr(key + ':used', ticketTTL) !== 1) return null;
    await cache.del(key);
    const ok = userId
      ? await allowCount('user:' + userId, visit.page)
      : await allowCount('device:' + device, visit.page, ip + ':' + request.headers.get('user-agent'));
    return ok ? visit : null;
  } catch {
    return null;
  }
}

export async function allowAppView(request: Request, userId: number, articleId: number) {
  if (request.method !== 'GET' || !userId || isAutomated(request, true)) return false;
  return allowCount('user:' + userId, 'article:' + articleId).catch(() => false);
}
