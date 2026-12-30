import { getDb } from "../src/lib/db/client.ts";
import { previewOrphans, pruneOrphans } from "../src/lib/media/prune.ts";
const db = getDb();
if (!db) throw Error("DATABASE_URL required");
const [, , command, flag, snapshot] = process.argv;
try {
  if (command === "orphans") {
    if (flag === "--apply" && /^[a-f0-9]{64}$/.test(snapshot || "")) {
      const { removeStoredImages } =
        await import("../src/lib/storage/index.ts");
      const unused = await db.$transaction((tx) => pruneOrphans(tx, snapshot), {
        timeout: 60000,
        isolationLevel: "Serializable",
      });
      if (!unused) throw Error("Snapshot changed, review again");
      console.log({
        removed: unused.length,
        failed: await removeStoredImages(unused),
      });
    } else {
      const { count, bytes, snapshot } = await previewOrphans(db);
      console.log({ count, bytes, snapshot });
    }
  } else if (command === "push") {
    if (!process.env.EXPO_ACCESS_TOKEN || flag !== "--send")
      throw Error("Explicit --send and EXPO_ACCESS_TOKEN required");
    await db.$transaction(
      async (tx) => {
        const batch =
          await tx.$queryRaw`SELECT o.user_id,o.article_id,dev.token FROM foode.outbox o
   JOIN articles a ON a.id=o.article_id AND a.status='PUBLISHED'
   JOIN users u ON u.id=o.user_id AND u.status='ACTIVE'
   JOIN foode.follows f ON f.user_id=u.id AND f.coser_id=a.coser_id
   JOIN LATERAL (SELECT token FROM foode.devices WHERE user_id=u.id AND updated_at<=o.created_at ORDER BY updated_at DESC LIMIT 1) dev ON true
   LEFT JOIN configs c ON c.key='user_config:'||u.id
   WHERE sent_at IS NULL AND o.created_at>now()-interval '24 hours' AND coalesce(c.value,'') !~ '"enableSystemNotification"\\s*:\\s*false'
   ORDER BY o.created_at LIMIT 80 FOR UPDATE OF o SKIP LOCKED`;
        if (!batch.length) return;
        const response = await fetch("https://exp.host/--/api/v2/push/send", {
          method: "POST",
          signal: AbortSignal.timeout(12000),
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + process.env.EXPO_ACCESS_TOKEN,
          },
          body: JSON.stringify(
            batch.map((row) => ({
              to: row.token,
              title: "Foode",
              body: "关注的 Coser 有新作品",
              data: { articleId: String(row.article_id) },
            })),
          ),
        });
        if (!response.ok) throw Error("Push service " + response.status);
        const { data } = await response.json();
        for (const [i, row] of batch.entries()) {
          if (data[i]?.status === "ok")
            await tx.$executeRaw`UPDATE foode.outbox SET sent_at=now() WHERE user_id=${row.user_id} AND article_id=${row.article_id}`;
          if (data[i]?.details?.error === "DeviceNotRegistered")
            await tx.$executeRaw`DELETE FROM foode.devices WHERE token=${row.token}`;
        }
      },
      { timeout: 30000 },
    );
  } else throw Error("Use orphans or push");
} finally {
  await db.$disconnect();
}
