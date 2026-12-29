import { authLimit } from '@/lib/auth/limits';
import type { APIContext } from 'astro';
import { z } from 'zod';
import { json, localeOf, readBody } from '@/lib/api/handler';
import { consumeCode } from '@/lib/auth/email';
import { hashPassword } from '@/lib/auth/password';
import { getDb } from '@/lib/db/client';
import { localizePath } from '@/lib/i18n';
import { clearAuthCookies } from '@/lib/auth/session';

export async function POST(ctx: APIContext) {
  const body = await readBody(ctx);
  const locale = localeOf(ctx, body);
  const limited = await authLimit('reset', ctx.clientAddress, locale);
  if (limited) return limited;
  const input = z
    .object({
      email: z.email().max(120),
      code: z.string(),
      password: z.string().min(6).max(50),
      confirmPassword: z.string(),
    })
    .refine((v) => v.password === v.confirmPassword)
    .safeParse(body);
  const db = getDb();
  const failed = () =>
    json(
      {
        ok: false,
        message: locale === 'en' ? 'Check your code and passwords' : '请检查验证码和两次输入的密码',
      },
      422,
    );
  if (!input.success || !db) return failed();
  const { email, code, password } = input.data;
  if (!(await consumeCode(email, 'reset', code))) return failed();
  const users = await db.user.findMany({
    where: { email: { equals: email, mode: 'insensitive' } },
    take: 2,
    select: { id: true, email: true },
  });
  if (users.length !== 1) return failed();
  const id = users[0]!.id;
  const passwordHash = await hashPassword(password);
  await db.$transaction([
    db.user.update({ where: { id, email: users[0]!.email! }, data: { passwordHash } }),
    db.session.deleteMany({ where: { userId: id } }),
  ]);
  clearAuthCookies(ctx.cookies);
  return json({
    ok: true,
    message: locale === 'en' ? 'Password updated' : '密码已更新，请重新登录',
    redirect: localizePath('/login', locale),
  });
}
