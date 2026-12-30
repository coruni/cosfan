/**
 * 旧库兼容升级：执行 prisma/upgrade-coser-images.sql、prisma/extend.sql（幂等，事务内）。
 *
 * 全部 Foode 表（关注、已读、统计等）已写入 prisma/schema.prisma，由 `npm run db:push` 直接创建；
 * 关注通知触发器与旧站名迁移由应用启动后首个请求自动补齐（src/lib/foode-schema.ts）。
 *
 * 只依赖 `pg`（生产依赖）：不引入 src/lib/env.ts、不需要 dotenv / prisma，
 * standalone 生产包（npm ci --omit=dev）里也能直接运行：
 *   node scripts/foode-upgrade.mjs
 *   DATABASE_URL=postgresql://user:pass@host:5432/db node scripts/foode-upgrade.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";

/** 从 process.env 或项目根目录 .env 读取连接串（与 src/lib/env.ts 的优先级一致：环境变量优先）。 */
function databaseUrl() {
  const fromEnv = process.env.DATABASE_URL;
  if (fromEnv) return fromEnv;
  for (const name of [".env", ".env.local"]) {
    const file = path.resolve(process.cwd(), name);
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      if (trimmed.slice(0, eq).trim() !== "DATABASE_URL") continue;
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      )
        value = value.slice(1, -1);
      if (value) return value;
    }
  }
  return undefined;
}

const url = databaseUrl();
if (!url) throw Error("DATABASE_URL required");
const client = new Client({ connectionString: url });
await client.connect();
try {
  await client.query("BEGIN");
  await client.query("SET LOCAL lock_timeout='5s'");
  const legacy = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='articles' AND column_name='category_id'",
  );
  if (legacy.rowCount && !process.argv.includes("--legacy"))
    throw Error("Backup and stop old clients, then pass --legacy");
  const before = legacy.rowCount
    ? (
        await client.query(
          "SELECT id, category_id AS owner FROM articles ORDER BY id",
        )
      ).rows
    : null;
  for (const name of ["upgrade-coser-images", "extend"]) {
    const sql = await readFile(
      new URL("../prisma/" + name + ".sql", import.meta.url),
      "utf8",
    );
    await client.query(sql.replace(/^(BEGIN|COMMIT);\s*$/gm, ""));
  }
  if (
    before &&
    JSON.stringify(before) !==
      JSON.stringify(
        (
          await client.query(
            "SELECT id,coser_id AS owner FROM articles ORDER BY id",
          )
        ).rows,
      )
  )
    throw Error("Association mismatch");
  await client.query("COMMIT");
  console.log("Foode schema ready");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  await client.end();
}
