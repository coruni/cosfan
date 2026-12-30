import { readFile } from "node:fs/promises";
import { Client } from "pg";
import { env } from "../src/lib/env.ts";
if (!env.databaseUrl) throw Error("DATABASE_URL required");
const client = new Client({ connectionString: env.databaseUrl });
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
  for (const name of ["upgrade-coser-images", "extend", "foode"]) {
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
