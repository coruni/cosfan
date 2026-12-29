/**
 * 运行时环境变量集中读取。
 * 数据层已全部本地化（Prisma + PostgreSQL），不再依赖上游业务 API。
 *
 * 取值顺序：
 *   1. process.env（生产环境 / 平台注入）
 *   2. 进程内解析的项目根目录 .env（dev 与 standalone 都适用）
 * 不依赖 dotenv，避免仅为读取几个变量引入运行时依赖。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

let fileEnv: Record<string, string> | null = null;

function parseEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    // 去掉成对引号
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function fromFile(): Record<string, string> {
  if (fileEnv) return fileEnv;
  fileEnv = {};
  for (const name of ['.env.local', '.env']) {
    const candidate = path.resolve(process.cwd(), name);
    if (!existsSync(candidate)) continue;
    fileEnv = { ...fileEnv, ...parseEnvFile(candidate) };
  }
  return fileEnv;
}

function read(...keys: string[]): string | undefined {
  const fileValues = fromFile();
  for (const key of keys) {
    const value = process.env[key] ?? fileValues[key];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

export const env = {
  smtpHost: read('SMTP_HOST'), smtpPort: Number(read('SMTP_PORT') || 465),
  smtpUser: read('SMTP_USER'), smtpPass: read('SMTP_PASS'), smtpFrom: read('SMTP_FROM'),
  emailSecret: read('EMAIL_CODE_SECRET'),
  /** 站点对外域名，用于 SEO canonical / og:url */
  siteUrl: read('PUBLIC_SITE_URL', 'NEXT_PUBLIC_SITE_URL') ?? 'http://localhost:4321',

  /** PostgreSQL 连接串（Prisma 使用） */
  databaseUrl: read('DATABASE_URL'),

  requestLimit: Number(read('REQUESTS_PER_MINUTE') ?? 600),
  redisEncryptionKey: read('REDIS_ENCRYPTION_KEY'),
  /** Redis 连接串；未配置时普通缓存使用进程内存 */
  redisUrl: read('REDIS_URL'),

  /** Redis key 前缀，便于多环境共用一个实例 */
  redisPrefix: read('REDIS_PREFIX') ?? 'cosfan:',

  /** 缓存默认 TTL（秒） */
  cacheTtl: Number(read('CACHE_TTL') ?? 60),

  /** 会话 cookie 名称 */
  cookie: {
    access: 'access_token',
    refresh: 'refresh_token',
    device: 'device_id',
    expired: 'auth_expired',
  },

  isProd: process.env.NODE_ENV === 'production',

  /**
   * 内容审核（nsfwpy 自托管识别服务，https://github.com/HG-ha/nsfwpy）。
   * 未配置 baseUrl 时审核功能整体跳过（发布流程照常，任务不入队）。
   */
  moderation: {
    /** nsfwpy 服务地址，如 http://127.0.0.1:8000（POST /classify 识别） */
    detectorUrl: read('NUDENET_URL') ?? '',
    baseUrl: read('NSFWPY_URL') ?? '',
    /** 审核 worker 是否随站点进程启动（默认开，可独立进程关闭） */
    worker: (read('NSFWPY_WORKER') ?? 'true') !== 'false',
    /** 每批最多审核多少张图（含封面+图集）；超出部分自动分批续审，不会丢弃 */
    maxImages: Number(read('NSFWPY_MAX_IMAGES') ?? 30) || 30,
    /**
     * 额外升格为 NSFW 的 nsfwpy 类别（逗号分隔，按段精确匹配）。
     *
     * 默认只列明确色情类别：porn / hentai —— 与内置映射一致（归 EXPLICIT）。
     * 刻意不含 sexy（擦边，不算 NSFW）与 drawing / neutral（安全类别）。
     */
    nsfwLabels: (read('NSFWPY_NSFW_LABELS') ?? 'porn,hentai')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  },

  /**
   * 外部资料补全：作品与角色走 Bangumi 百科（动画 / 游戏 / 书籍 / 三次元）
   * + AniList 动画兜底，Coser 走 X（官方 API 或公共镜像）与微博（Cookie / 开放平台）。
   * 全部为可选配置，缺省也能工作（功能降级），不使用搜索引擎。
   */
  enrich: {
    /** Bangumi v0 API 要求带可识别的 User-Agent（建议含站点/联系方式） */
    bangumiUserAgent:
      read('BANGUMI_USER_AGENT') ??
      `cosfan/0.1 (${read('PUBLIC_SITE_URL') ?? 'http://localhost:4321'})`,
    /** X 官方 API v2 Bearer Token；留空则回退到 fxtwitter 公共镜像 */
    xBearerToken: read('X_BEARER_TOKEN') ?? '',
    /** 微博 Cookie（浏览器登录后复制）；用于微博用户资料与按名字搜索微博账号 */
    weiboCookie: read('WEIBO_COOKIE') ?? '',
    weiboMobileCookie: read('WEIBO_MOBILE_COOKIE') ?? '',
    weiboSessionKey: read('WEIBO_SESSION_KEY') ?? '',
    /** 微博开放平台 access_token（可选；配置后优先走官方 users/show 接口） */
    weiboToken: read('WEIBO_ACCESS_TOKEN') ?? '',
    /** 单个外部请求超时（毫秒） */
    timeoutMs: Number(read('ENRICH_TIMEOUT_MS') ?? 8000) || 8000,
  },
} as const;
