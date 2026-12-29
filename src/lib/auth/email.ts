import { getCache, cacheGet, cacheSet, cacheDel } from '../cache';
import { createHmac, randomInt } from 'node:crypto';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import { env } from '../env';
import { getDb } from '../db/client';

type Purpose = 'register' | 'reset';
const keyOf = (email: string, purpose: Purpose) => purpose + ':' + email.trim().toLowerCase();
const digest = (key: string, code: string) =>
  createHmac('sha256', env.emailSecret!)
    .update(key + ':' + code)
    .digest('hex');

export async function sendCode(email: string, purpose: Purpose, ip: string) {
  const db = getDb();
  if (
    !db ||
    !env.smtpHost ||
    !env.smtpFrom ||
    (env.emailSecret?.length ?? 0) < 32 ||
    !z.email().max(120).safeParse(email).success
  )
    return false;
  const key = keyOf(email, purpose);
  const now = Date.now();
  const code = String(randomInt(100000, 1000000));
  const hash = digest(key, code);
  // PostgreSQL still enforces both limits if Redis is unavailable or evicts a key.
  const bucket = 'ip:' + digest('ip', ip) + ':' + Math.floor(now / 3600000);
  const cooldown = 'email:cooldown:' + digest('email', key);
  try {
    if (await (await getCache()).incr('limit:email:' + bucket, 3600) > 30) return false;
  } catch {
    // The transaction below is authoritative.
  }
  if (await cacheGet(cooldown)) return false;
  const reserved = await db.$transaction(async (tx) => {
    await tx.emailChallenge.deleteMany({ where: { createdAt: { lt: new Date(now - 3600000) } } });
    const limit = await tx.emailChallenge.upsert({
      where: { key: bucket },
      create: { key: bucket, digest: '', attempts: 1 },
      update: { attempts: { increment: 1 } },
    });
    if (limit.attempts > 30) return false;
    await tx.emailChallenge.deleteMany({ where: { key, createdAt: { lt: new Date(now - 60000) } } });
    return (
      (await tx.emailChallenge.createMany({ data: [{ key, digest: hash }], skipDuplicates: true }))
        .count === 1
    );
  });
  if (!reserved) return false;
  await cacheSet(cooldown, true, 60);
  if (
    purpose === 'reset' &&
    !(await db.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } }))
  )
    return true;
  try {
    const transport = nodemailer.createTransport({
      host: env.smtpHost,
      port: env.smtpPort,
      secure: env.smtpPort === 465,
      requireTLS: true,
      auth: env.smtpUser ? { user: env.smtpUser, pass: env.smtpPass } : undefined,
      connectionTimeout: 10000,
      socketTimeout: 15000,
    });
    await transport.sendMail({
      from: env.smtpFrom,
      to: email,
      subject:
        purpose === 'reset' ? 'CosFan 密码重置 / Password reset' : 'CosFan 注册验证 / Registration',
      text:
        '验证码 / Verification code: ' +
        code +
        '\n10 分钟内有效，请勿转发。Valid for 10 minutes. Do not share.',
    });
    return true;
  } catch {
    await cacheDel(cooldown);
    await db.emailChallenge.deleteMany({ where: { key, digest: hash } });
    return false;
  }
}

export async function consumeCode(email: string, purpose: Purpose, code: string) {
  const db = getDb();
  if (!db || !env.emailSecret || !/^\d{6}$/.test(code)) return false;
  const key = keyOf(email, purpose);
  return db.$transaction(async (tx) => {
    const claimed = await tx.emailChallenge.updateMany({
      where: { key, attempts: { lt: 5 }, createdAt: { gt: new Date(Date.now() - 600000) } },
      data: { attempts: { increment: 1 } },
    });
    if (!claimed.count) return false;
    return (
      (await tx.emailChallenge.deleteMany({ where: { key, digest: digest(key, code) } })).count === 1
    );
  });
}
