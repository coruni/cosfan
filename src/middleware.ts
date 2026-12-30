import {getDb} from '@/lib/db/client';
import {metric} from '@/lib/foode';
import { trafficLimit } from '@/lib/auth/limits';
import { getPublicConfig } from '@/lib/api/endpoints';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { defineMiddleware } from 'astro:middleware';
import {
  AUTH_PATHS,
  PROTECTED_PATHS,
  SECURITY_HEADERS,
  DEFAULT_LOCALE,
  LOCALES,
  type Locale,
} from '@/lib/constants';

/** 绝对不允许被搜索引擎收录的路径（私密/后台页面） */
const NO_INDEX_PREFIXES = [
  '/download',
  '/profile',
  '/settings',
  '/dashboard',
  '/forgot-password',
  '/login',
  '/register',
];

const NO_INDEX_VALUE = 'noindex, nofollow, noarchive, noimageindex';
import { stripLocale } from '@/lib/i18n';
import { resolveDeviceId } from '@/lib/auth/session';
import { startModerationWorker } from '@/lib/moderation';
import { ensureDefaultConfigsOnce } from '@/lib/config/bootstrap';
import { ensureFoodeSchemaOnce } from '@/lib/foode-schema';
import { isPageVisit, newVisitTicket, registerVisit } from '@/lib/visit-filter';

function detectLocale(pathname: string): { locale: Locale; bare: string } {
  const segments = pathname.split('/').filter(Boolean);
  const first = segments[0];
  if (first && (LOCALES as readonly string[]).includes(first)) {
    return {
      locale: first as Locale,
      bare: `/${segments.slice(1).join('/')}`.replace(/\/$/, '') || '/',
    };
  }
  return { locale: DEFAULT_LOCALE, bare: pathname || '/' };
}

/**
 * 全局中间件：
 * 1. 语言识别：/en/* 剥离前缀后「重写」渲染同一份页面（无双份路由文件）
 * 2. device_id cookie 初始化
 * 3. 认证路由守卫（仅基于 cookie 存在性，零 API 调用）
 * 4. 安全响应头
 */
export const onRequest = defineMiddleware(async (context, next) => {
  const url = new URL(context.request.url);
  const { locale, bare } = detectLocale(url.pathname);

  context.locals.locale = locale;
  context.locals.pathname = stripLocale(bare);

  /** 成人分区与私密页面：在响应头层面再打一道 noindex（重定向也生效） */
  const guardRobots = (response: Response): Response => {
    if (NO_INDEX_PREFIXES.some((p) => bare === p || bare.startsWith(`${p}/`))) {
      response.headers.set('X-Robots-Tag', NO_INDEX_VALUE);
    }
    return response;
  };

  // Localized requests re-enter middleware after rewriting to the default path.
  const exempt = /^\/(?:_astro|uploads|api\/(?:thumb|pay|health))(?:\/|$)/.test(bare);
  if (!context.locals.trafficChecked && !exempt && !context.isPrerendered) {
    context.locals.trafficChecked = true;
    const limited = await trafficLimit(context.clientAddress, locale);
    if (limited) {void metric("risk","rate-limit");return limited;}
  }

  // 预置 device_id（与旧版中间件行为一致）
  // 公开抓取文件不需要访客标识，保留维护模式和安全响应头检查。
  const crawlFile = /^\/(?:robots\.txt|sitemap\.xml|sitemaps\/(?:pages|(?:articles|cosers|works)-[1-9]\d*)\.xml)$/.test(url.pathname);
  const deviceId = crawlFile ? undefined : resolveDeviceId(context.cookies);

  // 惰性启动内容审核后台 worker（幂等，仅首个请求真正启动一次；
  // 未配置 NSFWPY_URL 时内部直接返回，不产生任何开销）
  startModerationWorker();

  // 惰性补齐默认系统配置（幂等，仅首个请求真正写库一次）。
  // 生产环境跑不到 seed 脚本，新库 configs 表为空会让站点名/Logo/SEO/注册开关全部落空，
  // 这里在首个请求时把默认项写进去；已存在的键不会被覆盖。
  await ensureDefaultConfigsOnce();
  // 惰性补齐 foode 触发器与旧站名迁移（幂等，仅首个请求执行一次）。
  // 表结构本身由 schema.prisma + prisma db push 维护，这里只补 db push 无法表达的部分。
  await ensureFoodeSchemaOnce();

  const settings = await getPublicConfig();
  const route = bare.replace(/\/+$/, '') || '/';
  const maintenance =
    settings.system_maintenance &&
    !/^\/(?:login$|forgot-password$|dashboard(?:\/|$)|api\/(?:auth|pay)(?:\/|$)|_astro\/|uploads\/)/.test(
      route,
    );
  const listGuard =
    settings.content_list_require_login &&
    /^\/(?:$|discover$|search$|cosers(?:\/|$)|parody(?:\/|$))/.test(route);
  const prefix = locale === DEFAULT_LOCALE ? '' : `/${locale}`;

  const isAuthPath = AUTH_PATHS.some((p) => bare === p || bare.startsWith(`${p}/`));
  const isProtected = PROTECTED_PATHS.some((p) => bare === p || bare.startsWith(`${p}/`));

  const visitor =
    maintenance || listGuard || isProtected || isAuthPath ? await getSession(context) : null;
  const isAuthenticated = !!visitor?.isAuthenticated;
  if (maintenance && !isAdmin(visitor?.user ?? null)) {
    const message =
      locale === 'en' ? 'Under maintenance. Please try again later.' : '网站维护中，请稍后再试。';
    const headers = { 'Retry-After': '600', 'Cache-Control': 'no-store' };
    return route.startsWith('/api/')
      ? Response.json({ ok: false, message }, { status: 503, headers })
      : new Response(message, {
          status: 503,
          headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
        });
  }
  if (isAuthenticated && isAuthPath) {
    return guardRobots(context.redirect(`${prefix}/`, 302));
  }

  if (!isAuthenticated && (isProtected || listGuard)) {
    return guardRobots(
      context.redirect(`${prefix}/login?redirect=${encodeURIComponent(url.pathname + url.search)}`, 302),
    );
  }

  // 非默认语言：重写内部路径，复用同一份页面组件（浏览器地址不变）
  const ticket = !context.locals.visitTicket && !context.isPrerendered && isPageVisit(context.request, route)
    ? newVisitTicket() : undefined;
  if (ticket) context.locals.visitTicket = ticket;
  const started=Date.now();
  const response =
    locale === DEFAULT_LOCALE
      ? await next()
      : await context.rewrite(`${bare === '/' ? '/' : bare}${url.search}`);

  if (locale===DEFAULT_LOCALE && route.startsWith('/api/')) {
    if (route.startsWith('/api/admin/') && context.request.method!=='GET') {
      const actor=context.locals.session?.user?.id;
      await getDb()?.$executeRawUnsafe('INSERT INTO audit(actor,action,status,elapsed_ms) VALUES($1,$2,$3,$4)',actor?BigInt(actor):null,(context.request.method+' '+route).slice(0,160),response.status,Date.now()-started).catch(()=>{});
    }
    if(route.includes('download'))void metric('download',response.ok?'ok':'blocked');
    if(route.includes('thumb')&&!response.ok)void metric('image','error');
  }
  if (ticket && deviceId && response.status === 200 && response.headers.get('Content-Type')?.startsWith('text/html')) {
    response.headers.set('Cache-Control', 'private, no-store');
    await registerVisit(ticket, context.request, route, deviceId, context.locals.session?.user?.id ?? null,context.locals.searchEmpty);
  }

  if (context.locals.session?.isAuthenticated && response.headers.get('Content-Type')?.startsWith('text/html')) {
    response.headers.set('Cache-Control', 'private, no-store');
  }

  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    response.headers.set(key, value);
  }

  return guardRobots(response);
});
