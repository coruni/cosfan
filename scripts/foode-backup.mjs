import { mkdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { env } from "../src/lib/env.ts";

const dir = path.resolve(
  process.env.FOODE_BACKUP_DIR || path.join(homedir(), "FoodeBackups"),
);
const id = new Date().toISOString().replace(/[:.]/g, "-");
const target = path.join(dir, id + ".partial");
if (!env.databaseUrl) throw Error("DATABASE_URL required");
const url = new URL(env.databaseUrl);
const pg = {
  ...process.env,
  PGHOST: url.hostname,
  PGPORT: url.port || "5432",
  PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password),
};
if (url.searchParams.has("sslmode"))
  pg.PGSSLMODE = url.searchParams.get("sslmode");
function run(tool, args) {
  const exe =
    tool.startsWith("pg_") && process.env.PG_BIN
      ? path.join(process.env.PG_BIN, tool)
      : tool;
  const child = spawnSync(exe, args, {
    env: pg,
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (child.error || child.status !== 0)
    throw child.error || Error(tool + " failed");
}
await mkdir(target, { recursive: true, mode: 0o700 });
const dump = path.join(target, "database.dump");
run("pg_dump", ["-Fc", "--no-password", "--file", dump]);
run("pg_restore", ["--list", dump]);
if (
  !process.argv.includes("--database-only") &&
  (await stat("uploads").catch(() => null))
) {
  const archive = path.join(target, "uploads.tar");
  run("tar", ["--exclude=uploads/.cache", "-cf", archive, "uploads"]);
  run("tar", ["-tf", archive]);
}
await rename(target, path.join(dir, id));
console.log(path.join(dir, id));
