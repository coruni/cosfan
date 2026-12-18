BEGIN;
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
