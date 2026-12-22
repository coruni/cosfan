-- 旧库升级。先确认旧应用已停止使用 articles.category_id，并备份数据库。
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'articles'::regclass
             AND attname = 'category_id' AND NOT attisdropped) THEN
    -- 保留原有的文章关联、外键和索引。两个字段同时存在时由管理员核对数据。
    ALTER TABLE articles RENAME COLUMN category_id TO coser_id;
  END IF;
END $$;

ALTER TABLE articles ADD COLUMN IF NOT EXISTS nsfw_manual boolean NOT NULL DEFAULT false;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS nsfw_all_articles boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS moderation_jobs (
  id bigserial PRIMARY KEY,
  article_id bigint NOT NULL REFERENCES articles(id) ON DELETE CASCADE ON UPDATE CASCADE,
  kind varchar(20) NOT NULL DEFAULT 'ARTICLE',
  status varchar(20) NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  run_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  result text,
  error text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL,
  finished_at timestamp(3)
);
CREATE INDEX IF NOT EXISTS moderation_jobs_status_run_at_idx ON moderation_jobs(status, run_at);
CREATE INDEX IF NOT EXISTS moderation_jobs_article_id_idx ON moderation_jobs(article_id);
COMMIT;
