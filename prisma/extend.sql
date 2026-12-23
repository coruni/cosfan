BEGIN;
ALTER TABLE works ADD COLUMN IF NOT EXISTS aliases text NOT NULL DEFAULT '';
ALTER TABLE characters ADD COLUMN IF NOT EXISTS aliases text NOT NULL DEFAULT '';
ALTER TABLE articles ADD COLUMN IF NOT EXISTS nsfw_manual boolean NOT NULL DEFAULT false;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS nsfw_all_articles boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS site_visit_daily (
  day date NOT NULL,
  visitor varchar(64) NOT NULL,
  views integer NOT NULL DEFAULT 1,
  PRIMARY KEY (day, visitor)
);
CREATE TABLE IF NOT EXISTS email_challenges (
  key text PRIMARY KEY, digest text NOT NULL, attempts integer NOT NULL DEFAULT 0,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS points_entries (
  id bigserial PRIMARY KEY, user_id bigint NOT NULL, event text UNIQUE NOT NULL,
  name text NOT NULL, points integer NOT NULL, created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS points_entries_user_id_idx ON points_entries(user_id);
COMMIT;
