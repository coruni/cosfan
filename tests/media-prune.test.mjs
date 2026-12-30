import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { previewOrphans, pruneArticleMedia, pruneOrphans } from '../src/lib/media/prune.ts';

test('deleting an article retains shared media and linked previews until the last reference', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE TABLE articles(id bigint PRIMARY KEY, cover text, content text, summary text);
    CREATE TABLE article_images(article_id bigint, url text);
    CREATE TABLE downloads(article_id bigint, url text);
    CREATE TABLE users(avatar text);
    CREATE TABLE categories(avatar text, cover text, background text);
    CREATE TABLE works(LIKE categories);
    CREATE TABLE characters(LIKE categories);
    CREATE TABLE configs(value text);
    CREATE TABLE banners(image text);
    CREATE TABLE media_assets(id bigint, url text, size int, article_id bigint, baked_from_id bigint);
    INSERT INTO articles VALUES (2, '/cover', '![a](/inline)', null), (3, null, null, null);
    INSERT INTO article_images VALUES (3, '/gallery'), (2, '/gallery');
    INSERT INTO downloads VALUES (2, '/download');
    INSERT INTO banners VALUES ('/banner');
    INSERT INTO media_assets VALUES
      (1, '/exclusive', 18, null, null), (2, '/exclusive-blur', 9, null, 1),
      (3, '/gallery', 16, null, null), (4, '/gallery-blur', 4, null, 3),
      (5, '/cover', 15, null, null), (6, '/inline', 22, null, null),
      (7, '/banner', 12, null, null), (8, '/unrelated', 45, null, null),
      (9, '/download', 40, null, null);
  `);
  const tx = {
    async $queryRaw(parts, ...values) {
      return (await db.query(parts.join('$1'), values)).rows;
    },
    mediaAsset: {
      updateMany: ({ where, data }) => db.query(
        'UPDATE media_assets SET article_id=$1 WHERE id=ANY($2) AND article_id IS NULL',
        [data.articleId, where.id.in]),
      async deleteMany({ where }) {
        assert.equal(where.articleId, null);
        const result = await db.query('DELETE FROM media_assets WHERE id=ANY($1) AND article_id IS NULL', [where.id.in]);
        return { count: result.affectedRows };
      },
    },
  };
  const removed = await pruneArticleMedia(tx, ['/exclusive', '/gallery', '/cover', '/inline', '/banner', '/download']);
  assert.deepEqual(removed.map(a => a.url).sort(), ['/exclusive', '/exclusive-blur']);
  assert.equal(Number((await db.query('SELECT article_id FROM media_assets WHERE id=4')).rows[0].article_id), 2);
  await db.exec('DELETE FROM article_images; UPDATE media_assets SET article_id=null WHERE id IN (3,4)');
  assert.deepEqual((await pruneArticleMedia(tx, ['/gallery'])).map(a => a.url).sort(), ['/gallery', '/gallery-blur']);
  assert.deepEqual((await db.query('SELECT url FROM media_assets ORDER BY id')).rows.map(r => r.url),
    ['/cover', '/inline', '/banner', '/unrelated', '/download']);

  await db.exec(`
    INSERT INTO users VALUES ('https://example.org/uploads/2026/01/avatar.webp?w=480');
    INSERT INTO configs VALUES ('{"logo":"/logo"}');
    INSERT INTO media_assets VALUES
      (10, '/uploads/2026/01/avatar.webp', 10, null, null),
      (11, '/logo', 9, null, null), (12, '/article-only', 10, 2, null),
      (13, '/linked-blur', 10, null, 12), (14, '/unused-blur', 5, null, 8);
  `);
  const preview = await previewOrphans(tx);
  assert.equal(preview.count, 2);
  assert.equal(preview.bytes, 50);
  // Even an unchanged count must not authorize deleting a different set.
  await db.exec(`
    INSERT INTO article_images VALUES (2, '/unrelated');
    INSERT INTO media_assets VALUES (15, '/new', 45, null, null), (16, '/new-blur', 5, null, 15);
  `);
  assert.equal(await pruneOrphans(tx, preview.snapshot), null);
  const latest = await previewOrphans(tx);
  assert.equal(latest.count, 2);
  assert.deepEqual((await pruneOrphans(tx, latest.snapshot)).map(a => a.url), ['/new', '/new-blur']);
  assert.equal((await previewOrphans(tx)).count, 0);
  assert.equal((await db.query('SELECT * FROM media_assets')).rows.length, 10);
});

test('storage cleanup removes the upload and cached sizes without following arbitrary paths', async t => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const cwd = process.cwd();
  const dir = await mkdtemp(path.join(tmpdir(), 'cosfan-prune-'));
  t.after(async () => {
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  const { removeStoredImages } = await import('../src/lib/storage/index.ts');
  const { thumbCachePath } = await import('../src/lib/media/thumb-server.ts');
  const rel = '2026/01/0123456789abcdef.webp';
  const thumb = thumbCachePath(rel, 480);
  await mkdir(path.dirname(thumb), { recursive: true });
  await mkdir('uploads/2026/01', { recursive: true });
  await writeFile(thumb, 'thumb');
  await writeFile('uploads/' + rel, 'image');
  await writeFile('unrelated.webp', 'keep');
  await removeStoredImages([
    { url: '/uploads/' + rel, size: 5 },
    { url: '/uploads/2026/01/../../../unrelated.webp', size: 4 },
  ]);
  await assert.rejects(readFile(thumb), { code: 'ENOENT' });
  await assert.rejects(readFile('uploads/' + rel), { code: 'ENOENT' });
  assert.equal(await readFile('unrelated.webp', 'utf8'), 'keep');
});
