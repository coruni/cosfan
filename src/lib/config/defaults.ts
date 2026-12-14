/**
 * 默认系统配置清单 —— 唯一事实源是同目录的 defaults.json。
 *
 * 背景：这份清单原本只写在 scripts/seed.mjs（开发期脚本）里，导致
 *   - 生产部署跑不到 seed（standalone 装的是 npm ci --omit=dev，dotenv / prisma 都在 devDependencies）
 *   - 新建的生产库 configs 表是空的 → getPublicConfig() 返回 {}，
 *     站点名 / Logo / SEO / 注册开关等全部走空值，后台「系统设置」也是空表单
 *
 * 现在这份清单由应用在启动时自动补齐（见 ./bootstrap.ts），
 * seed 脚本也改为引用同一份数据，两边不会再漂移。
 *
 * 为什么数据放在 JSON 而不是写在本文件里：
 *   scripts/ 下的生产脚本要能在**没有 devDependencies 的服务器上**直接读到这份清单，
 *   而 standalone 部署包里不含 src/ 的 TS 源码。JSON 两边都能读
 *   （应用用 import，脚本用 fs.readFileSync），不需要编译步骤。
 *
 * 注意：本文件**不 import 任何项目内模块**，以便 Node 脚本直接 import 它。
 */
import defaultsJson from './defaults.json' with { type: 'json' };

export interface DefaultConfig {
  /** 配置键，唯一 */
  key: string;
  /** 默认值（统一用字符串存，读取时按 BOOL/NUM 键集合转换） */
  value: string;
  /** 后台分组 */
  group: string;
  /** 后台显示的说明 */
  remark: string;
}

export const DEFAULT_CONFIGS: readonly DefaultConfig[] = defaultsJson as DefaultConfig[];

/**
 * 写入默认配置所需的最小 db 能力（PrismaClient 天然满足）。
 * 用结构化类型而非 import PrismaClient，好让本文件能被 Node 脚本直接 import。
 */
export interface ConfigWriter {
  config: {
    findMany(args: { select: { key: true } }): Promise<Array<{ key: string }>>;
    createMany(args: {
      data: Array<{ key: string; value: string; group: string; remark: string }>;
      skipDuplicates?: boolean;
    }): Promise<{ count: number }>;
  };
}

export interface EnsureDefaultConfigsResult {
  /** 本次实际写入的条数 */
  inserted: number;
  /** 默认配置总条数 */
  total: number;
  /** 写入前已存在的条数 */
  existing: number;
}

/**
 * 补齐缺失的默认配置。
 *
 * 语义要点：
 *  - **只补缺失**：已存在的 key 一律不动，管理员改过的值不会被默认值覆盖。
 *  - **幂等**：重复调用不会产生副作用，也不会重复插入。
 *  - **不删多余**：库里存在但不在默认清单里的 key（例如 storage_state）保持原样。
 */
export async function ensureDefaultConfigs(db: ConfigWriter): Promise<EnsureDefaultConfigsResult> {
  const total = DEFAULT_CONFIGS.length;
  const rows = await db.config.findMany({ select: { key: true } });
  const existingKeys = new Set(rows.map((row) => row.key));

  const missing = DEFAULT_CONFIGS.filter((item) => !existingKeys.has(item.key));
  if (missing.length === 0) {
    return { inserted: 0, total, existing: rows.length };
  }

  const { count } = await db.config.createMany({
    data: missing.map((item) => ({
      key: item.key,
      value: item.value,
      group: item.group,
      remark: item.remark,
    })),
    // 并发启动时（多实例 / 多进程）可能同时补齐，靠唯一键 + skipDuplicates 兜底
    skipDuplicates: true,
  });

  return { inserted: count, total, existing: rows.length };
}
