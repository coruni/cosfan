import { env } from './env';

export const SITE_URL = env.siteUrl;

/**
 * 列表页每页条数。
 *
 * 必须同时是「桌面网格列数（6）」和「手机列数（2）」的整数倍，
 * 否则最后一行会缺格，出现视觉空挡。
 * 24 = 6 × 4 = 2 × 12，桌面 4 行、手机 12 行，刚好铺满。
 */
export const PAGE_SIZE = 24;

/** 桌面端网格最大列数（与 grid 类里最大的 grid-cols-N 保持一致） */
export const GRID_COLUMNS = 6;

export const ROUTES = {
  HOME: '/',
  LOGIN: '/login',
  REGISTER: '/register',
  ARTICLE: (id: string | number) => `/article/${id}`,
  COSER: (id: string | number) => `/cosers/${id}`,
  SEARCH: '/search',
  USER: (id: string | number) => `/user/${id}`,
  PROFILE: '/profile',
  SETTINGS: '/settings',
  VIP: '/vip',
  NSFW: '/nsfw',
  DISCOVER: '/discover',
  COSERS: '/cosers',
  DASHBOARD: '/dashboard',
  DOWNLOAD: (id: string | number) => `/download/cosplay/${id}`,
  PARODY: (id: string | number) => `/parody/${id}`,
} as const;

export const STORAGE_KEYS = {
  ACCESS_TOKEN: 'access_token',
  REFRESH_TOKEN: 'refresh_token',
  USER_INFO: 'user_info',
  DEVICE_ID: 'device_id',
  THEME: 'theme',
} as const;

export const PAGINATION = {
  DEFAULT_PAGE: 1,
  DEFAULT_PAGE_SIZE: 20,
  MAX_PAGE_SIZE: 100,
} as const;

/** 需要登录才能访问的路径前缀（不含语言前缀） */
export const PROTECTED_PATHS = ['/profile', '/settings', '/wallet', '/dashboard', '/nsfw'];

/** 已登录用户不应再访问的路径 */
export const AUTH_PATHS = ['/login', '/register'];

export const LOCALES = ['zh', 'en'] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'zh';

/** 站点安全响应头 */
export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-XSS-Protection': '1; mode=block',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};
