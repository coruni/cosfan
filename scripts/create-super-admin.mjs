/**
 * 一次性超级管理员引导脚本。
 *
 * 用法：npm run admin:create
 *
 * 行为：
 *   1. 从项目根目录 .env 读取 SUPER_ADMIN_USERNAME / SUPER_ADMIN_PASSWORD / SUPER_ADMIN_EMAIL
 *      —— 凭据只认 .env，脚本不生成、不打印明文密码。
 *   2. 确保 super-admin 角色存在，并拥有全部权限。
 *   3. 创建（或重置）该超级管理员账户并绑定 super-admin 角色。
 *   4. 禁用 seed 默认账户（admin / editor / demo），避免弱密码账户留在生产环境。
 *
 * 幂等：可重复执行。账户已存在时只更新密码与状态，不重复插入；
 *      执行后会在 .env 写入 ADMIN_BOOTSTRAPPED=1 作为"已完成"标记。
 */
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { hash } from 'bcryptjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV_FILE = path.join(ROOT, '.env');

/** seed 脚本创建、密码已公开在源码里的默认账户 */
const SEED_ACCOUNTS = ['admin', 'editor', 'demo'];

/** ---------------------------------------------------------------- 工具 */

/** 读取项目根 .env（dotenv 只读 process.cwd()，这里显式定位根目录） */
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

/**
 * 往 .env 追加键值（已存在则原地替换）。
 * 保留原有注释与顺序，仅在缺失时追加到文件末尾。
 */
function upsertEnv(key, value) {
  let content = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf8') : '';
  const line = `${key}=${value}`;
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(content)) {
    content = content.replace(re, line);
  } else {
    if (!content.endsWith('\n')) content += '\n';
    content += `${line}\n`;
  }
  writeFileSync(ENV_FILE, content, 'utf8');
}

/** ---------------------------------------------------------------- 主流程 */

async function main() {
  const fileEnv = readEnvFile();

  // 凭据与连接串统一从根目录 .env 兜底：dotenv 只认 process.cwd()，
  // 从子目录执行脚本时它会读不到，这里用文件解析结果补齐。
  const username = (process.env.SUPER_ADMIN_USERNAME || fileEnv.SUPER_ADMIN_USERNAME || '').trim();
  const password = process.env.SUPER_ADMIN_PASSWORD || fileEnv.SUPER_ADMIN_PASSWORD || '';
  const email = (process.env.SUPER_ADMIN_EMAIL || fileEnv.SUPER_ADMIN_EMAIL || '').trim();
  const databaseUrl =
    process.env.DATABASE_URL ||
    fileEnv.DATABASE_URL ||
    'postgresql://postgres:postgres@localhost:5432/cosfan';

  if (!username || !password) {
    console.error(
      '❌ 缺少凭据。请先在项目根目录 .env 中填写：\n' +
        '     SUPER_ADMIN_USERNAME=你的用户名\n' +
        '     SUPER_ADMIN_PASSWORD=你的密码\n' +
        '   （SUPER_ADMIN_EMAIL 可选）',
    );
    process.exit(1);
  }

  if (password.length < 8) {
    console.error('❌ SUPER_ADMIN_PASSWORD 至少 8 位。');
    process.exit(1);
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  console.log('[bootstrap] 已连接数据库');

  try {
    await client.query('BEGIN');

    // ---- 1. 角色：确保 super-admin 存在
    const roleRes = await client.query(
      `INSERT INTO roles (name, label, is_active) VALUES ('super-admin', '超级管理员', TRUE)
       ON CONFLICT (name) DO UPDATE SET label = EXCLUDED.label, is_active = TRUE
       RETURNING id`,
    );
    const roleId = roleRes.rows[0].id;

    // ---- 2. 权限：super-admin 拥有全部权限
    await client.query(
      `INSERT INTO role_permissions (role_id, permission_id)
       SELECT $1::bigint, id FROM permissions
       ON CONFLICT DO NOTHING`,
      [roleId],
    );
    const permCount = await client.query(
      'SELECT count(*)::int AS n FROM role_permissions WHERE role_id = $1',
      [roleId],
    );
    console.log(`[bootstrap] 角色 super-admin 就绪，权限 ${permCount.rows[0].n} 项`);

    // ---- 3. 账户：创建或重置超管
    const hashValue = await hash(password, 10);
    const userRes = await client.query(
      `INSERT INTO users (username, nickname, email, password_hash, status, points, wallet, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'ACTIVE', 0, 0, NOW(), NOW())
       ON CONFLICT (username) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             email = COALESCE(NULLIF(EXCLUDED.email, ''), users.email),
             status = 'ACTIVE',
             updated_at = NOW()
       RETURNING id, (xmax = 0) AS inserted`,
      [username, username, email || null, hashValue],
    );
    const userId = userRes.rows[0].id;
    const isNew = userRes.rows[0].inserted === true;

    await client.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ($1::bigint, $2::bigint)
       ON CONFLICT DO NOTHING`,
      [userId, roleId],
    );
    console.log(
      `[bootstrap] 超级管理员${isNew ? '已创建' : '已重置'}：${username}（id=${userId}）`,
    );

    // ---- 4. 禁用 seed 默认账户（保留超管本体）
    if (!SEED_ACCOUNTS.includes(username)) {
      const banRes = await client.query(
        `UPDATE users SET status = 'BANNED', updated_at = NOW()
         WHERE username = ANY($1::varchar[]) AND status <> 'BANNED'`,
        [SEED_ACCOUNTS],
      );
      console.log(
        `[bootstrap] 已禁用 seed 默认账户 ${SEED_ACCOUNTS.join(' / ')}（${banRes.rowCount} 个）`,
      );
    } else {
      console.log(`[bootstrap] 超管用户名与 seed 账户同名，跳过禁用步骤`);
    }

    await client.query('COMMIT');

    // ---- 5. 写入 .env 完成标记（放在事务外，避免与回滚脱节）
    upsertEnv('ADMIN_BOOTSTRAPPED', '1');
    console.log('[bootstrap] 已在 .env 写入 ADMIN_BOOTSTRAPPED=1');
    console.log('\n✅ 完成。现在可用该账户登录后台。');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('❌ 引导失败：', err.message);
    process.exit(1);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('❌ 异常：', err);
  process.exit(1);
});
