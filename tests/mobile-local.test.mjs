import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import test from "node:test";

// Explicitly opt in against a local dev database and its local Astro server.
test(
  "mobile sessions, membership preview and private lists",
  { skip: process.env.TEST_MOBILE_LOCAL !== "1" },
  async () => {
    const connectionString = process.env.DATABASE_URL;
    assert.ok(
      ["localhost", "127.0.0.1"].includes(new URL(connectionString).hostname),
    );
    const db = new pg.Client({ connectionString });
    await db.connect();
    const username = "test" + randomUUID().slice(0, 12),
      password = randomUUID();
    const cookies = new Map();
    async function call(path, body, status = 200) {
      const res = await fetch("http://127.0.0.1:4321/api/mobile/" + path, {
        method: body ? "POST" : "GET",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          // Exercise the same visit accounting as the native Android client.
          "User-Agent": "okhttp/4.12.0",
          Cookie: [...cookies].map(([k, v]) => k + "=" + v).join("; "),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      for (const header of res.headers.getSetCookie()) {
        const [k, v] = header.split(";")[0].split("=");
        cookies.set(k, v);
      }
      const data = await res.json();
      assert.equal(
        res.status,
        status,
        path + " " + (data.message || res.status),
      );
      return data;
    }
    let id, coserId;
    const original = "/uploads/" + username + ".jpg";
    const blurred = "https://example.invalid/" + username + "-blur.jpg";
    try {
      assert.equal((await call("account")).user, null);
      for (const path of [
        "tasks",
        "follows",
        "feed",
        "orders",
        "messages",
        "favorites",
        "likes",
        "history",
        "points",
        "invites",
        "reports",
        "status",
      ])
        await call(path, null, 401);
      await call("gallery?id=bad", null, 400);
      await call("register", {
        username,
        email: username + "@example.com",
        password,
      });
      const me = await call("account");
      assert.equal(me.user.username, username);
      await call("profile", { nickname: "Test", bio: "Mobile test profile" });
      assert.equal((await call("tasks")).signed, false);
      await call("community", { action: "checkIn" });
      await call("community", { action: "checkIn" }, 422);
      await call("community", { action: "profileReward" });
      const tasks = await call("tasks");
      assert.equal(tasks.signed, true);
      assert.equal(tasks.profileClaimed, true);
      assert.equal(tasks.readClaimed, false);
      await call("feed?mode=bogus", null, 400);
      await call("community", { action: "readReward" }, 422);
      assert.equal((await call("account")).user.nickname, "Test");
      await call("notifications", {
        enableSystemNotification: true,
        enableLikeNotification: false,
      });
      assert.equal((await call("account")).prefs.enableLikeNotification, false);
      await call("order", { plan: "invalid" }, 422);
      await call("community", { action: "resolve", id: 1 }, 422);
      await call("logout", {});
      assert.equal((await call("account")).user, null);
      await call("login", { account: username, password });
      id = (
        await db.query(
          "insert into articles(title,status,require_membership,updated_at) values ($1,'PUBLISHED',true,now()) returning id",
          [username],
        )
      ).rows[0].id;
      await db.query(
        "insert into article_images(article_id,url,sort) select $1,'/uploads/test-'||i||'.jpg',i from generate_series(1,80) i",
        [id],
      );
      await db.query(
        "update article_images set url=$1 where article_id=$2 and sort=1",
        [original, id],
      );
      await db.query("update articles set cover=$1 where id=$2", [
        original,
        id,
      ]);
      await db.query(
        "with asset as (insert into media_assets(url,exposure,updated_at) values ($1,'PARTIAL',now()) returning id) insert into media_assets(url,is_baked,baked_from_id,updated_at) select $2,true,id,now() from asset",
        [original, blurred],
      );
      coserId = (
        await db.query(
          "insert into categories(name,updated_at) values ($1,now()) returning id",
          [username],
        )
      ).rows[0].id;
      await db.query("update articles set coser_id=$1 where id=$2", [
        coserId,
        id,
      ]);
      await call("community", { action: "follow", id: coserId });
      assert.equal((await call("follows")).items[0].id, coserId);
      assert.equal(
        (await call("cosers?q=" + username)).items[0].following,
        true,
      );
      assert.equal((await call("feed?mode=following")).items[0].id, id);
      await call("community", { action: "unfollow", id: coserId });
      assert.deepEqual((await call("follows")).items, []);
      const preview = await call("gallery?id=" + id);
      assert.equal(preview.offline, false);
      assert.equal(preview.locked, true);
      assert.ok(preview.images.length < 80);
      assert.ok(!JSON.stringify(preview).includes("test-80.jpg"));
      await db.query(
        "update users set is_member=true where id=$1 and username=$2",
        [me.user.id, username],
      );
      const full = await call("gallery?id=" + id);
      assert.equal(full.images.length, 80);
      for (const [action, list] of [
        ["favorite", "favorites"],
        ["like", "likes"],
      ]) {
        assert.equal(
          (await call("engage", { action, articleId: id })).active,
          true,
        );
        assert.equal((await call(list)).items[0].id, id);
      }
      assert.equal((await call("history")).items[0].id, id);
      for (const nsfwView of [false, true, false]) {
        await call("sensitive", { nsfwView });
        assert.equal((await call("account")).prefs.nsfwView, nsfwView);
        const photo = (await call("gallery?id=" + id)).images[0];
        assert.equal(photo.src.split("?")[0], nsfwView ? original : blurred);
        assert.equal(Boolean(photo.imageId), !nsfwView);
        for (const path of [
          "gallery?q=" + username,
          "history",
          "favorites",
          "likes",
        ]) {
          const card = (await call(path)).items.find((c) => c.id === id);
          assert.ok(
            card &&
              decodeURIComponent(card.cover).includes(
                nsfwView ? original : blurred,
              ),
            path,
          );
        }
      }
      await call("logout", {});
      await call("orders", null, 401);
    } finally {
      await db.query("delete from media_assets where url in ($1,$2)", [
        original,
        blurred,
      ]);
      if (id)
        await db.query("delete from articles where id=$1 and title=$2", [
          id,
          username,
        ]);
      if (coserId)
        await db.query("delete from categories where id=$1 and name=$2", [
          coserId,
          username,
        ]);
      const row = (
        await db.query("select id from users where username=$1 and email=$2", [
          username,
          username + "@example.com",
        ])
      ).rows[0];
      if (row) {
        await db.query("delete from messages where user_id=$1", [row.id]);
        await db.query("delete from configs where key=$1", [
          "user_config:" + row.id,
        ]);
        await db.query("delete from users where id=$1 and username=$2", [
          row.id,
          username,
        ]);
      }
      await db.end();
    }
  },
);
