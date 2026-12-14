/**
 * 默认系统配置的启动期补齐。
 *
 * 为什么要自动补：
 *   生产环境跑的是 `npm ci --omit=dev` 的独立部署包，dotenv / prisma 都在
 *   devDependencies，服务器上既跑不了 `npm run seed` 也不该跑（seed 会连带
 *   灌入演示作品）。结果就是新建的生产库 configs 表为空，
 *   getPublicConfig() 返回 {} —— 站点名、Logo、SEO、注册开关全部落空。
 *
 * 所以把"写入默认配置"这件事交给应用自己：
 *   进程首次用到配置时补齐一次，**只补缺失的键**，管理员改过的值不会被覆盖。
 *
 * 幂等性：
 *   - 进程内用 Promise 守卫，同一进程只执行一次
 *   - 失败会把守卫清空，下次请求会重试（数据库晚于应用起来的情况能自愈）
 *   - 写入本身用 skipDuplicates，多实例并发启动也不会重复插入
 */
import { getDb } from '@/lib/db/client';
import { ensureDefaultConfigs, type EnsureDefaultConfigsResult } from './defaults';

/** 进程内只执行一次的守卫 */
let pending: Promise<EnsureDefaultConfigsResult | null> | null = null;
/** 已经成功补齐过就不再重复尝试 */
let done = false;

export interface ConfigBootstrapResult extends EnsureDefaultConfigsResult {
  /** 是否补写过（false 表示此前已就绪或本次失败） */
  applied: boolean;
  /** 失败原因 */
  error?: string;
}

/**
 * 确保默认系统配置存在。永不抛异常 —— 配置缺失不该让整站 500。
 */
export async function ensureDefaultConfigsOnce(): Promise<ConfigBootstrapResult> {
  if (done) {
    return { applied: false, inserted: 0, total: 0, existing: 0 };
  }

  if (!pending) {
    pending = (async (): Promise<EnsureDefaultConfigsResult | null> => {
      const db = getDb();
      // 未配置 DATABASE_URL：降级为不写库（页面仍可渲染，只是配置为空）
      if (!db) return null;

      try {
        const result = await ensureDefaultConfigs(db);
        if (result.inserted > 0) {
          console.log(`[config] 已写入默认系统配置 ${result.inserted} 项（共 ${result.total} 项）`);
        }
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[config] 写入默认系统配置失败，下次请求会重试:', message);
        // 失败不缓存，允许后续请求重试
        pending = null;
        return null;
      }
    })();
  }

  const result = await pending;
  if (result) {
    done = true;
    return { ...result, applied: result.inserted > 0 };
  }
  return { applied: false, inserted: 0, total: 0, existing: 0, error: '未写入' };
}

/** 仅供测试：重置进程内守卫 */
export function __resetConfigBootstrap(): void {
  pending = null;
  done = false;
}
