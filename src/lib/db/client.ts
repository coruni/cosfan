import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { env } from '../env';

/**
 * Prisma 客户端单例。
 * - 开发环境复用 globalThis，避免 HMR 反复创建连接池
 * - 未配置 DATABASE_URL 时返回 null，调用方需做降级（页面仍可用上游 API 渲染）
 */
const globalForPrisma = globalThis as unknown as {
  __prisma?: PrismaClient | null;
};

let warned = false;

export function getDb(): PrismaClient | null {
  if (globalForPrisma.__prisma !== undefined) return globalForPrisma.__prisma;

  if (!env.databaseUrl) {
    if (!warned) {
      console.warn('[db] 未配置 DATABASE_URL，Prisma 持久化已跳过');
      warned = true;
    }
    globalForPrisma.__prisma = null;
    return null;
  }

  try {
    const adapter = new PrismaPg({ connectionString: env.databaseUrl });
    const client = new PrismaClient({ adapter, log:[{emit:"event",level:"query"}] });
    client.$on("query",e=>{if(e.duration>=500) console.warn("[db] slow query",e.duration,"ms",e.target)});
    globalForPrisma.__prisma = client;
    return client;
  } catch (error) {
    console.error('[db] Prisma 初始化失败:', error);
    globalForPrisma.__prisma = null;
    return null;
  }
}

/** 数据库是否可用 */
export function hasDb(): boolean {
  return getDb() !== null;
}

export type Db = NonNullable<ReturnType<typeof getDb>>;
