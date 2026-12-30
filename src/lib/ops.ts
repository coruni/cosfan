import { getDb } from "./db/client";
import { dayKey } from "./foode";

export async function operations() {
  const db = getDb();
  if (!db) return [];
  const today = dayKey();
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL statement_timeout = '3500ms'`;
    await tx.$executeRaw`SET LOCAL lock_timeout = '750ms'`;
    return tx.$queryRaw<{ kind: string; label: string; n: number }[]>`
 WITH days AS (SELECT DISTINCT user_id,day FROM foode.reads),
 cohort AS (SELECT user_id,min(day) first_day FROM days GROUP BY user_id),
 retention AS (SELECT delta,round(100.0*count(d.user_id)/count(*),1) n FROM cohort c
 CROSS JOIN (VALUES(1),(7),(30)) v(delta)
 LEFT JOIN days d ON c.user_id=d.user_id AND d.day=c.first_day+delta
 WHERE c.first_day+delta<=${today}::date GROUP BY delta),
 payments AS (SELECT user_id,min(paid_at) first_paid,max(paid_at) last_paid,count(*) FILTER(WHERE plan IS NOT NULL AND article_id IS NULL) passes FROM orders WHERE status='PAID' GROUP BY user_id),
 series AS (
 SELECT kind,label,sum(n)::float n FROM foode.metrics WHERE day>=${dayKey(-29)}::date AND kind<>'view' GROUP BY kind,label
 UNION ALL SELECT 'retention','D'||delta,n FROM retention
 UNION ALL SELECT 'business','completion',round(100.0*count(*) FILTER(WHERE finished)/nullif(count(*),0),1) FROM foode.reads WHERE day>=${dayKey(-29)}::date
 UNION ALL SELECT 'business','paid',round(100.0*count(p.user_id)/nullif(count(*),0),1) FROM users u LEFT JOIN payments p ON p.user_id=u.id WHERE u.created_at>=now()-interval '30 days'
 UNION ALL SELECT 'business','repeat',round(100.0*count(*) FILTER(WHERE passes>1)/nullif(count(*),0),1) FROM payments WHERE passes>0
 UNION ALL SELECT 'storage',role,round(sum(size)/1048576.0,2) FROM media_assets GROUP BY role
 UNION ALL SELECT 'coser',c.name,sum(m.n) FROM foode.metrics m JOIN articles a ON a.id::text=m.label JOIN categories c ON c.id=a.coser_id WHERE m.kind='view' AND m.day>=${dayKey(-29)}::date GROUP BY c.name
 UNION ALL SELECT 'growth',c.name,sum(CASE WHEN m.day>=${dayKey(-6)}::date THEN m.n ELSE -m.n END) FROM foode.metrics m JOIN articles a ON a.id::text=m.label JOIN categories c ON c.id=a.coser_id WHERE m.kind='view' AND m.day>=${dayKey(-13)}::date GROUP BY c.name
 UNION ALL SELECT 'admin',action||' · '||status,count(*) FROM foode.audit WHERE created_at>=now()-interval '30 days' GROUP BY action,status
 ) SELECT kind,label,n FROM (SELECT *,row_number() OVER(PARTITION BY kind ORDER BY n DESC,label) pos FROM series WHERE n IS NOT NULL) s WHERE pos<=10 ORDER BY kind,pos`;
  }, { maxWait: 1000, timeout: 4500 });
}
