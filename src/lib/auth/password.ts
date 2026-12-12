import { compare, hash } from 'bcryptjs';

/** bcrypt 轮数：兼顾安全与登录耗时 */
const ROUNDS = 10;

export async function hashPassword(plain: string): Promise<string> {
  return hash(plain, ROUNDS);
}

/** 校验密码；hash 缺失（第三方登录账号）一律失败 */
export async function verifyPassword(plain: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  try {
    return await compare(plain, stored);
  } catch {
    return false;
  }
}
