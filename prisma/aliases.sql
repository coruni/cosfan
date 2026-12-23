BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE works ADD COLUMN IF NOT EXISTS aliases text NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS aliases text NOT NULL DEFAULT '';
-- 旧版角色表缺少后台编辑和批量更新用到的字段。
ALTER TABLE characters ADD COLUMN IF NOT EXISTS background text;
COMMIT;
