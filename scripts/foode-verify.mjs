import { Client } from "pg";
import { env } from "../src/lib/env.ts";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const url = new URL(env.databaseUrl);
if (!["localhost", "127.0.0.1"].includes(url.hostname) || !process.argv[2])
  throw Error("Local DB and dump file required");
const name = "foode_verify_" + randomBytes(10).toString("hex");
const client = new Client({ connectionString: url.href });
await client.connect();
function run(cmd, args, extra) {
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    env: { ...process.env, ...extra },
  });
  if (r.status !== 0) throw r.error || Error("Verification failed");
}
try {
  await client.query("CREATE DATABASE " + name + " TEMPLATE template0");
  try {
    url.pathname = "/" + name;
    run(
      join(process.env.PG_BIN || "", "pg_restore"),
      [
        "--exit-on-error",
        "--no-owner",
        "--no-privileges",
        "--dbname=" + name,
        process.argv[2],
      ],
      {
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGHOST: url.hostname,
        PGPORT: url.port || "5432",
      },
    );
    const copy = new Client({ connectionString: url.href });
    await copy.connect();
    try {
      console.log((await copy.query("SELECT count(*) FROM articles")).rows);
    } finally {
      await copy.end();
    }
    run(
      process.execPath,
      [
        "--import",
        "./scripts/ts-loader.mjs",
        "scripts/foode-upgrade.mjs",
        "--legacy",
      ],
      { DATABASE_URL: url.href },
    );
  } finally {
    await client.query("DROP DATABASE " + name);
  }
} finally {
  await client.end();
}
