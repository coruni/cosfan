import type { AstroCookies } from 'astro';
import { env } from '../env';
import type { AuthContext } from '../api/auth-context';
import { getProfile, logoutRemote, refreshAccessToken } from '../api/endpoints';
import type { User } from '../validation/models';
import { cacheDel, cacheKey } from '../cache';

export interface Session {
  auth: AuthContext;
  user: User | null;
  isAuthenticated: boolean;
  /** 本次解析中刷新过 token，需要写回 cookie */
  refreshed: boolean;
}

export function generateDeviceId(): string {
  const rand = Math.random().toString(36).slice(2);
  return `device_${rand}${Date.now().toString(36)}`;
}

/** 读取或初始化 device_id（写入 cookie，1 年有效） */
export function resolveDeviceId(cookies: AstroCookies): string {
  const existing = cookies.get(env.cookie.device)?.value;
  if (existing) return existing;

  const deviceId = generateDeviceId();
  cookies.set(env.cookie.device, deviceId, {
    path: '/',
    maxAge: 60 * 60 * 24 * 365,
    sameSite: 'lax',
    httpOnly: false,
  });
  return deviceId;
}

export function getAuthContext(cookies: AstroCookies): AuthContext {
  const accessToken = cookies.get(env.cookie.access)?.value;
  return {
    token: accessToken || undefined,
    deviceId: cookies.get(env.cookie.device)?.value,
    deviceType: 'server',
  };
}

export function persistTokens(cookies: AstroCookies, tokens: { token: string; refreshToken?: string }) {
  cookies.set(env.cookie.access, tokens.token, {
    path: '/',
    maxAge: 60 * 60 * 24 * 7,
    sameSite: 'lax',
    httpOnly: false,
  });
  if (tokens.refreshToken) {
    cookies.set(env.cookie.refresh, tokens.refreshToken, {
      path: '/',
      maxAge: 60 * 60 * 24 * 30,
      sameSite: 'lax',
      httpOnly: false,
    });
  }
  // 清除过期标记
  cookies.delete(env.cookie.expired, { path: '/' });
}

export function clearAuthCookies(cookies: AstroCookies) {
  cookies.delete(env.cookie.access, { path: '/' });
  cookies.delete(env.cookie.refresh, { path: '/' });
  cookies.delete(env.cookie.expired, { path: '/' });
}

/**
 * 解析当前会话：读取 token → 拉取用户资料。
 * token 失效时用 refresh_token 自动续期一次，并写回 cookie。
 */
export async function resolveSession(cookies: AstroCookies): Promise<Session> {
  const deviceId = resolveDeviceId(cookies);
  const accessToken = cookies.get(env.cookie.access)?.value;
  const refreshToken = cookies.get(env.cookie.refresh)?.value;

  const base: Session = {
    auth: { deviceId, deviceType: 'server' },
    user: null,
    isAuthenticated: false,
    refreshed: false,
  };

  if (!accessToken) return base;

  const initial = { ...base.auth, token: accessToken };
  let user = await getProfile(initial);

  if (!user && refreshToken) {
    const refreshed = await refreshAccessToken(refreshToken, base.auth);
    if (refreshed.ok && refreshed.tokens) {
      persistTokens(cookies, refreshed.tokens);
      const auth = { ...base.auth, token: refreshed.tokens.token };
      user = await getProfile(auth);
      if (user) {
        void cacheDel(cacheKey.user(user.id));
        return { auth, user, isAuthenticated: true, refreshed: true };
      }
    }
    clearAuthCookies(cookies);
    return base;
  }

  if (!user) {
    // token 存在但已失效：清掉，避免中间件反复重定向
    cookies.set(env.cookie.expired, '1', { path: '/', maxAge: 60, sameSite: 'lax' });
    clearAuthCookies(cookies);
    return base;
  }

  return { ...base, auth: initial, user, isAuthenticated: true };
}

export function isAdmin(user: User | null): boolean {
  if (!user?.roles?.length) return false;
  return user.roles.some(
    (role) => (role.name === 'admin' || role.name === 'super-admin') && role.isActive !== false,
  );
}

export async function logout(cookies: AstroCookies) {
  const auth = getAuthContext(cookies);
  if (auth.token) await logoutRemote(auth);
  clearAuthCookies(cookies);
}
