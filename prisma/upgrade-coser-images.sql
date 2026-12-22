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
CREATE TABLE IF NOT EXISTS media_assets (
  id bigserial PRIMARY KEY,
  url text NOT NULL UNIQUE,
  content_hash varchar(64) UNIQUE,
  filename varchar(200),
  mime varchar(80),
  size integer,
  width integer,
  height integer,
  role varchar(20) NOT NULL DEFAULT 'GALLERY',
  article_id bigint REFERENCES articles(id) ON DELETE SET NULL ON UPDATE CASCADE,
  is_baked boolean NOT NULL DEFAULT false,
  baked_from_id bigint REFERENCES media_assets(id) ON DELETE SET NULL ON UPDATE CASCADE,
  exposure varchar(20) NOT NULL DEFAULT 'UNREVIEWED',
  exposure_score double precision,
  moderation_status varchar(20) NOT NULL DEFAULT 'NONE',
  violations text,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS media_assets_article_id_idx ON media_assets(article_id);
CREATE INDEX IF NOT EXISTS media_assets_exposure_idx ON media_assets(exposure);
CREATE INDEX IF NOT EXISTS media_assets_is_baked_idx ON media_assets(is_baked);
COMMIT;
