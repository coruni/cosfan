-- Additive upgrade, independent of Prisma's public schema. Run after db:push.
CREATE SCHEMA IF NOT EXISTS foode;
CREATE TABLE IF NOT EXISTS foode.follows (
  user_id bigint REFERENCES users ON DELETE CASCADE,
  coser_id bigint REFERENCES categories ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id,coser_id)
);
CREATE INDEX IF NOT EXISTS follows_coser ON foode.follows(coser_id);
CREATE TABLE IF NOT EXISTS foode.preferences (
  user_id bigint REFERENCES users ON DELETE CASCADE,
  article_id bigint REFERENCES articles ON DELETE CASCADE,
  hidden boolean NOT NULL DEFAULT false,
  folder varchar(40),
  PRIMARY KEY(user_id,article_id)
);
CREATE TABLE IF NOT EXISTS foode.reads (
  day date NOT NULL,
  user_id bigint REFERENCES users ON DELETE CASCADE,
  article_id bigint REFERENCES articles ON DELETE CASCADE,
  finished boolean NOT NULL DEFAULT false,
  PRIMARY KEY(day,user_id,article_id)
);
CREATE INDEX IF NOT EXISTS reads_user ON foode.reads(user_id,day);
CREATE TABLE IF NOT EXISTS foode.metrics (
  day date NOT NULL, kind text NOT NULL, label varchar(128) NOT NULL, n bigint NOT NULL DEFAULT 1,
  PRIMARY KEY(day,kind,label)
);
CREATE TABLE IF NOT EXISTS foode.devices (
  token text PRIMARY KEY, user_id bigint NOT NULL REFERENCES users ON DELETE CASCADE,
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS foode.outbox (
  user_id bigint REFERENCES users ON DELETE CASCADE, article_id bigint REFERENCES articles ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz,
  PRIMARY KEY(user_id,article_id)
);
CREATE TABLE IF NOT EXISTS foode.audit (
  id bigserial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), actor bigint,
  action varchar(160) NOT NULL, status int NOT NULL, elapsed_ms int NOT NULL
);
ALTER TABLE foode.audit ADD COLUMN IF NOT EXISTS reason varchar(500);
CREATE TABLE IF NOT EXISTS foode.rights (
  article_id bigint PRIMARY KEY REFERENCES articles ON DELETE CASCADE,
  reference varchar(500) NOT NULL, editor bigint NOT NULL, updated_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS foode.badges (
  user_id bigint PRIMARY KEY REFERENCES users ON DELETE CASCADE, frame varchar(20) NOT NULL
);
CREATE OR REPLACE FUNCTION foode.on_publish() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'PUBLISHED' OR NEW.coser_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status='PUBLISHED' AND OLD.coser_id IS NOT DISTINCT FROM NEW.coser_id THEN RETURN NEW; END IF;
  WITH fresh AS (
    INSERT INTO foode.outbox(user_id,article_id)
    SELECT f.user_id,NEW.id FROM foode.follows f
    JOIN users u ON u.id=f.user_id AND u.status='ACTIVE'
    LEFT JOIN configs c ON c.key='user_config:' || f.user_id
    WHERE f.coser_id=NEW.coser_id AND coalesce(c.value,'') !~ '"enableSystemNotification"\s*:\s*false'
    ON CONFLICT DO NOTHING RETURNING user_id
  )
  INSERT INTO messages(user_id,type,title,content)
    SELECT user_id,'SYSTEM','关注更新 · Foode',left(NEW.title,200) || ' · /article/' || NEW.id FROM fresh;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER foode_publish AFTER INSERT OR UPDATE OF status,coser_id ON articles
FOR EACH ROW EXECUTE FUNCTION foode.on_publish();
UPDATE configs SET value='Foode' WHERE key='site_name' AND lower(trim(value))='cosfan';
UPDATE configs SET value=regexp_replace(value,'CosFan','Foode','gi')
WHERE key IN ('site_description','site_subtitle') AND value ILIKE '%CosFan%';
