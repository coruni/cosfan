/**
 * Foode 表结构（关注、收藏偏好、已读、指标、设备、待发队列、审核、授权、徽章）
 * 已全部写入 prisma/schema.prisma，由 `npm run db:push` 创建在 public schema。
 *
 * 这里只处理 db push 无法表达的剩余部分，应用首个请求时幂等补齐：
 *   1. 关注更新通知触发器（public.foode_on_publish + articles 上的 foode_publish）
 *   2. 旧站名 CosFan → Foode 的一次性配置迁移
 *
 * 同一事务内用 advisory lock 串行执行，多实例并发启动安全；失败不缓存，下次请求重试。
 */
import { getDb } from './db/client';

/** 按顺序执行即可，全部幂等；导出供测试在 PGlite 中直接回放。 */
export const FOODE_SCHEMA_SQL: string[] = [
  `CREATE OR REPLACE FUNCTION public.foode_on_publish() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'PUBLISHED' OR NEW.coser_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status='PUBLISHED' AND OLD.coser_id IS NOT DISTINCT FROM NEW.coser_id THEN RETURN NEW; END IF;
  WITH fresh AS (
    INSERT INTO public.outbox(user_id,article_id)
    SELECT f.user_id,NEW.id FROM public.follows f
    JOIN public.users u ON u.id=f.user_id AND u.status='ACTIVE'
    LEFT JOIN public.configs c ON c.key='user_config:' || f.user_id
    WHERE f.coser_id=NEW.coser_id AND coalesce(c.value,'') !~ '"enableSystemNotification"\\s*:\\s*false'
    ON CONFLICT DO NOTHING RETURNING user_id
  )
  INSERT INTO public.messages(user_id,type,title,content)
    SELECT user_id,'SYSTEM','关注更新 · Foode',left(NEW.title,200) || ' · /article/' || NEW.id FROM fresh;
  RETURN NEW;
END $$`,
  `DO $$
BEGIN
  DROP TRIGGER IF EXISTS foode_publish ON public.articles;
  CREATE TRIGGER foode_publish AFTER INSERT OR UPDATE OF status,coser_id ON public.articles
  FOR EACH ROW EXECUTE FUNCTION public.foode_on_publish();
END $$`,
  `UPDATE configs SET value='Foode' WHERE key='site_name' AND lower(trim(value))='cosfan'`,
  `UPDATE configs SET value=regexp_replace(value,'CosFan','Foode','gi')
WHERE key IN ('site_description','site_subtitle') AND value ILIKE '%CosFan%'`,
];

/** 进程内只执行一次 */
let pending: Promise<boolean> | null = null;
let done = false;
let warnedAt = 0;

/**
 * 确保触发器与旧站名迁移就绪。永不抛异常 —— 失败只告警，不影响正常请求。
 */
export async function ensureFoodeSchemaOnce(): Promise<void> {
  if (done) return;

  if (!pending) {
    pending = (async (): Promise<boolean> => {
      const db = getDb();
      if (!db) return false;

      try {
        await db.$transaction(
          async (tx) => {
            // pg_advisory_xact_lock 返回 void，Prisma 无法反序列化 void 列；
            // 套一层子查询只投影常量 1，锁仍会在事务内生效
            await tx.$queryRawUnsafe(
              `SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtext('foode.schema'))) AS auth_lock`,
            );
            for (const sql of FOODE_SCHEMA_SQL)
              await tx.$executeRawUnsafe(sql);
          },
          { timeout: 20000 },
        );
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const now = Date.now();
        if (now - warnedAt > 60_000) {
          warnedAt = now;
          console.warn(
            '[foode] 初始化关注通知触发器失败，请确认已对服务所用数据库执行 npm run db:push:',
            message,
          );
        }
        // 失败不缓存，后续请求重试
        pending = null;
        return false;
      }
    })();
  }

  if (await pending) done = true;
}

/** 仅供测试：重置进程内守卫 */
export function __resetFoodeSchema(): void {
  pending = null;
  done = false;
  warnedAt = 0;
}
