/**
 * 写入默认系统配置 —— 生产可用脚本。
 *
 * 为什么需要它：
 *   应用启动时会自动补齐默认配置（见 src/lib/config/bootstrap.ts），正常情况下
 *   不必手动跑这个脚本。但以下场景仍可能需要先手动补：
 *     - 想在开放流量之前先把站点名 / Logo / SEO 写好，避免首个访客看到空站点；
 *     - 数据库比应用晚就绪，短时间内补不上；
 *     - 需要确认生产库里到底有没有默认配置。
 *
 * 与 scripts/seed.mjs 的区别：
 *   - seed 会连带灌入演示用作品 / 文章 / 角色 / 轮播图，**不适合生产**
 *   - 本脚本只写 configs 表里的默认系统配置，不碰任何业务数据
 *
 * 依赖约束：只用 `pg`（生产依赖）。**不依赖 dotenv / prisma**，
 * 因为 standalone 部署包执行的是 npm ci --omit=dev，devDependencies 装不上。
 *
 * 用法：
 *   node scripts/ensure-default-config.mjs
 *   DATABASE_URL=postgres://... node scripts/ensure-default-config.mjs
 */
import { Client } from 'pg';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULTS_FILE = path.join(ROOT, 'src', 'lib', 'config', 'defaults.json');
const ENV_FILE = path.join(ROOT, '.env');

/** 读取项目根 .env（不依赖 dotenv：生产机上没装 devDependencies） */
function readEnvFile() {
  if (!existsSync(ENV_FILE)) return {};
  const out = {};
  for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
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

function loadDefaults() {
  if (!existsSync(DEFAULTS_FILE)) {
    throw new Error(`找不到默认配置清单：${DEFAULTS_FILE}`);
  }
  const list = JSON.parse(readFileSync(DEFAULTS_FILE, 'utf8'));
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('默认配置清单格式异常');
  }
  return list;
}

async function main() {
  const fileEnv = readEnvFile();
  const databaseUrl =
    process.env.DATABASE_URL || fileEnv.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/cosfan';

  const defaults = loadDefaults();
  console.log(`[config] 默认配置清单 ${defaults.length} 项`);

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const existing = await client.query('SELECT key FROM configs');
    const existingKeys = new Set(existing.rows.map((row) => row.key));

    const missing = defaults.filter((item) => !existingKeys.has(item.key));
    if (missing.length === 0) {
      console.log(`[config] 默认配置已齐全（${defaults.length} 项），无需写入`);
      return;
    }

    // ON CONFLICT DO NOTHING：只补缺失，已存在的值（管理员改过的）保持不变
    for (const item of missing) {
      await client.query(
        `INSERT INTO configs (key, value, "group", remark, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (key) DO NOTHING`,
        [item.key, item.value, item.group, item.remark],
      );
    }

    console.log(`[config] 已写入 ${missing.length} 项默认配置，已存在的 ${existingKeys.size} 项保持不变`);

    const after = await client.query('SELECT count(*)::int AS n FROM configs');
    console.log(`[config] 当前 configs 表共 ${after.rows[0].n} 行`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error('[config] 写入默认配置失败:', error instanceof Error ? error.message : error);
  process.exit(1);
});
