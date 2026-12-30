import { personalFeed } from "../src/lib/feed.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { dayKey, tasks, reward, updateProgress } from "../src/lib/foode.ts";
import { FOODE_SCHEMA_SQL } from "../src/lib/foode-schema.ts";

test("Foode additive migration, references, publication notices and progress", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE users(id bigint PRIMARY KEY,status text);
    CREATE TABLE categories(id bigint PRIMARY KEY);
    CREATE TABLE articles(id bigint PRIMARY KEY,status text,coser_id bigint,title text,image_count int);
    CREATE TABLE configs(key text,value text);
    CREATE TABLE messages(user_id bigint,type text,title text,content text);
    CREATE TABLE browse_histories(user_id bigint,article_id bigint,progress int);
    INSERT INTO users VALUES(1,'ACTIVE'),(2,'ACTIVE');
    INSERT INTO configs VALUES('site_name','CosFan'),('user_config:2','{"enableSystemNotification": false}');
    INSERT INTO categories VALUES(7);
    -- 表结构由 schema.prisma + db push 创建，这里只建测试用到的最小列集合
    CREATE TABLE follows(user_id bigint, coser_id bigint, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(user_id,coser_id));
    CREATE TABLE preferences(user_id bigint, article_id bigint, hidden boolean NOT NULL DEFAULT false, folder varchar(40), PRIMARY KEY(user_id,article_id));
    CREATE TABLE reads(day date NOT NULL, user_id bigint, article_id bigint, finished boolean NOT NULL DEFAULT false, PRIMARY KEY(day,user_id,article_id));
    CREATE TABLE outbox(user_id bigint, article_id bigint, created_at timestamptz NOT NULL DEFAULT now(), sent_at timestamptz, PRIMARY KEY(user_id,article_id));
    CREATE TABLE metrics(day date NOT NULL, kind text NOT NULL, label varchar(128) NOT NULL, n bigint NOT NULL DEFAULT 1, PRIMARY KEY(day,kind,label));
  `);
  // 触发器与站名迁移由应用启动时幂等补齐（执行两次验证幂等）
  for (let i = 0; i < 2; i++)
    for (const sql of FOODE_SCHEMA_SQL) await db.exec(sql);
  assert.equal(
    (await db.query("select value from configs where key='site_name'")).rows[0]
      .value,
    "Foode",
  );
  await db.exec(`
    INSERT INTO follows(user_id,coser_id) VALUES(1,7),(2,7);
    INSERT INTO articles VALUES(3,'DRAFT',7,'test',10);
    UPDATE articles SET status='PUBLISHED';
    UPDATE articles SET status='PUBLISHED';
    INSERT INTO browse_histories VALUES(1,3,0);
    INSERT INTO reads(day,user_id,article_id) VALUES('${dayKey()}',1,3);
  `);
  assert.deepEqual(
    (await db.query("select user_id from messages")).rows.map((r) =>
      Number(r.user_id),
    ),
    [1],
  );
  await db.exec(`
   ALTER TABLE articles ADD work_id bigint, ADD character_id bigint, ADD is_nsfw boolean DEFAULT false, ADD created_at timestamp DEFAULT now();
   ALTER TABLE categories ADD nsfw_all_articles boolean DEFAULT false;
   CREATE TABLE article_tags(article_id bigint,tag_id bigint);
   CREATE TABLE favorites(user_id bigint,article_id bigint);
   CREATE TABLE article_likes(user_id bigint,article_id bigint);
  `);
  const feedDb = {
    async $queryRaw(parts, ...args) {
      return (
        await db.query(
          parts.map((p, i) => (i ? "$" + i + p : p)).join(""),
          args,
        )
      ).rows;
    },
  };
  assert.equal(
    (await personalFeed(feedDb, 1n, "following", dayKey(), 1)).length,
    1,
  );
  await db.exec(
    "INSERT INTO preferences(user_id,article_id,hidden) VALUES(1,3,true)",
  );
  assert.equal((await personalFeed(feedDb, 1n, "you", dayKey(), 1)).length, 0);
  assert.equal(
    (await personalFeed(feedDb, 1n, "hidden", dayKey(), 1)).length,
    1,
  );
  const tx = {
    async $executeRaw(parts, ...args) {
      return (
        await db.query(
          parts.map((p, i) => (i ? "$" + i + p : p)).join(""),
          args,
        )
      ).affectedRows;
    },
  };
  assert.equal(await updateProgress(tx, 2n, 3n, 10), false);
  assert.equal(await updateProgress(tx, 1n, 3n, 11), false);
  assert.equal(await updateProgress(tx, 1n, 3n, 10), true);
  assert.equal(
    (await db.query("select finished from reads")).rows[0].finished,
    true,
  );
});
test("daily awards use UTC+8, unique events and seventh-day bonus", async () => {
  const now = Date.parse("2026-01-01T16:00:00Z");
  assert.equal(dayKey(0, now), "2026-01-02");
  const rows = [];
  const tx = {
    $queryRaw: async () => [{ n: 5 }],
    user: {
      findUniqueOrThrow: async () => ({
        nickname: "Sample",
        description: "Profile",
      }),
      update: async () => {},
    },
    pointsEntry: {
      findMany: async () => rows.filter((r) => r.event.startsWith("daily:")),
      count: async () => rows.length,
      createMany: async ({ data: [r] }) => {
        if (rows.some((v) => v.event === r.event)) return { count: 0 };
        rows.push(r);
        return { count: 1 };
      },
    },
  };
  for (let i = 6; i >= 0; i--)
    assert.equal(await reward(tx, 1n, "checkIn", 0, now - i * 86400000), true);
  assert.equal(rows[6].points, 25);
  assert.equal((await tasks(tx, 1n, now)).streak, 7);
  assert.equal(await reward(tx, 1n, "checkIn", 0, now), false);
  assert.equal(await reward(tx, 1n, "readReward", 0, now), true);
  assert.equal(await reward(tx, 1n, "readReward", 0, now), false);
  assert.equal(await reward(tx, 1n, "profileReward", 0, now), true);
  assert.equal(await reward(tx, 1n, "profileReward", 0, now), false);
});
