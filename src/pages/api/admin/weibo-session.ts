import type { APIRoute } from 'astro';
import { getSession } from '@/lib/auth/context';
import { isAdmin } from '@/lib/auth/session';
import { extractWeiboUid, readWeiboProfile } from '@/lib/enrich/coser';
import { getWeiboSessions, normalizeWeiboCookie, saveWeiboSessions, type WeiboSessions } from '@/lib/enrich/weibo-session';

export const POST: APIRoute = async (context) => {
  const session = await getSession(context);
  const respond = (message: string, status = 200) => Response.json(
    { ok: status < 400, message },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
  if (!isAdmin(session.user)) return respond('需要管理员权限', 403);
  if (!context.request.headers.get('Content-Type')?.startsWith('application/json')) {
    return respond('只接受 JSON 请求', 415);
  }
  try {
    const body = await context.request.json();
    if (body.action === 'clear') {
      await saveWeiboSessions(null);
      return respond('后台保存的凭据已清除，环境变量仍可生效。');
    }
    const credentials: WeiboSessions = {};
    for (const channel of ['desktop', 'mobile'] as const) {
      const value = body[channel];
      if (typeof value === 'string' && value.trim()) credentials[channel] = normalizeWeiboCookie(value);
    }
    if (body.action === 'save') {
      if (!Object.keys(credentials).length) return respond('请输入要保存的 Cookie。', 422);
      await saveWeiboSessions(credentials);
      return respond('微博凭据已保存。');
    }
    if (body.action === 'test') {
      const channel = body.channel === 'mobile' ? 'mobile' : 'desktop';
      const input = typeof body.profile === 'string' ? body.profile.trim() : '';
      const uid = extractWeiboUid(input) || input;
      const cookie = credentials[channel] || (await getWeiboSessions())[channel];
      if (!cookie) return respond('请先填写该域名的 Cookie。', 422);
      await readWeiboProfile(uid, channel, cookie);
      return respond('微博资料读取成功。');
    }
    return respond('未知操作', 422);
  } catch (error) {
    const text = error instanceof Error ? error.message : '';
    if (/^(请输入|请粘贴|微博未返回|无法读取已保存|后台保存微博凭据|请求超时|HTTP \d{3}$)/.test(text)) {
      return respond(text, 422);
    }
    return respond('微博请求失败，请检查服务器网络、会话是否过期，以及微博是否要求重新登录。', 502);
  }
};
