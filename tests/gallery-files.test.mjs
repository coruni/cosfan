import assert from 'node:assert/strict';
import test from 'node:test';
import { findTitleMatches } from '../src/lib/db/article-title.ts';
import { matchTitleName, matchTitleRelations, normalizeNewArticleTitle } from '../src/lib/article-title.ts';
import { captureGalleryDrop, galleryUploadBatches, orderGalleryFiles } from '../src/scripts/gallery-files.ts';

const image = name => new File(['image'], name, { type: 'image/png' });

test('folder and typed titles match a unique Coser, preferring the full name', () => {
  const names = ['小雨', '小雨酱', 'Ami_Ya', 'Ann'].map(name => ({ name }));
  assert.equal(matchTitleName('【小雨酱】_写真_01', names), names[1]);
  assert.equal(matchTitleName('第二期 - AMI YA', names), names[2]);
  assert.equal(matchTitleName('Anniversary', names), undefined);
  assert.equal(matchTitleName('小雨酱 & Ann', names), undefined);
  assert.equal(matchTitleName('小雨酱 & 小雨', names), undefined);
  assert.equal(matchTitleName('Ann', [...names, { name: 'ANN' }]), undefined);
});

test('title matching scopes names to the selected or recognized work', () => {
  const works = [{ id: '1', name: '星空' }, { id: '2', name: '海洋' }];
  const characters = works.map(w => ({ id: w.id, name: '小白', workId: w.id, workName: w.name }));
  assert.equal(matchTitleRelations('小白', works, characters).character, undefined);
  assert.deepEqual(matchTitleRelations('星空_小白', works, characters),
    { work: works[0], character: characters[0] });
  assert.equal(matchTitleRelations('星空_小白', works, characters, '2').character, characters[1]);
  assert.equal(matchTitleRelations('海洋 小白', works, [characters[0]]).character, undefined);
  assert.deepEqual(matchTitleRelations('小白', [], [characters[0]]).work, works[0]);
  assert.deepEqual(matchTitleRelations('星空 海洋 小白', works, characters), {});
});

test('gallery drops ignore GIF by extension or MIME even inside folders', () => {
  const keep = image('cover.png');
  const files = [image('extra.GiF'), new File(['gif'], 'other.png', { type: 'image/gif' }), keep];
  assert.deepEqual(orderGalleryFiles(files.map(file => ({ file, path: 'nested/' + file.name }))), [keep]);
});

test('gallery order keeps nested directory groups together', () => {
  const paths = ['Set 10/1.png', 'Set 2/Part 10/1.png', 'Set 2/10.png', 'Set 2/Part 2/20.png',
    'Set 2/2.png', 'Set 2/Part 2/3.png', '4.png', 'Set 10/readme.txt'];
  const items = paths.map(path => ({
    path,
    file: path.endsWith('.png') ? new File([path], path.split('/').at(-1)) : new File(['text'], 'readme.txt'),
  }));
  assert.deepEqual(orderGalleryFiles(items), [6, 4, 2, 5, 3, 1, 0].map(index => items[index].file));
});

test('dropped directory suggests its root title and reads every entry page', async () => {
  const entry = name => ({ name, isFile: true, file: callback => callback(image(name)) });
  const directory = (name, pages) => ({
    name, isDirectory: true, createReader: () => ({ readEntries: callback => callback(pages.shift() ?? []) }),
  });
  const root = directory('Root_web', [[directory('Nested', [[entry('10.png')], [entry('2.png')]])], [entry('5.png')]]);
  const { folderTitle, readFiles } = captureGalleryDrop({ items: [{ kind: 'file', webkitGetAsEntry: () => root }], files: [] });
  assert.equal(folderTitle, 'Root');
  const files = await readFiles();
  assert.deepEqual(files.map(({ path }) => path), ['Root_web/Nested/10.png', 'Root_web/Nested/2.png', 'Root_web/5.png']);
  assert.deepEqual(orderGalleryFiles(files).map(file => file.name), ['5.png', '2.png', '10.png']);
});

test('folder title requires a single root and removes only the trailing web suffix', () => {
  const relativeImage = (path) => Object.defineProperty(image('1.png'), 'webkitRelativePath', { value: path });
  const folder = relativeImage('My_web_Set_WEB/Nested/1.png');
  assert.equal(captureGalleryDrop({ items: [], files: [folder] }).folderTitle, 'My_web_Set');
  assert.equal(captureGalleryDrop({ items: [], files: [folder, relativeImage('Other/1.png')] }).folderTitle, '');
  assert.equal(captureGalleryDrop({ items: [], files: [image('My Set_web.png')] }).folderTitle, '');
});

test('upload batches maintain the supplied order', () => {
  const files = Array.from({ length: 73 }, (_, i) => image(`${i}.png`));
  const batches = [...galleryUploadBatches(files)];
  assert.deepEqual(batches.map(batch => batch.length), [36, 36, 1]);
  assert.deepEqual(batches.flat(), files);
});

test('tool titles normalize separators and select the character within the matched work', async () => {
  const title = normalizeNewArticleTitle('___小雨_  _星空＿白__雪__');
  assert.equal(title, '小雨 星空 白 雪');
  const rows = [
    { kind: 'work', id: '10', name: '星空' },
    { kind: 'character', id: '11', name: '白_雪', workId: '10', workName: '星空' },
    { kind: 'character', id: '12', name: '白 雪', workId: '20', workName: '海洋' },
  ];
  const db = { $queryRaw: async () => rows };
  const match = await findTitleMatches(db, title, '', true);
  assert.equal(match.work.id, '10');
  assert.equal(match.character.id, '11');
  assert.equal((await findTitleMatches(db, '白 雪', '', true)).character, undefined);
  assert.equal((await findTitleMatches(db, '星空', '', true)).character, undefined);
});

test('quick review only accepts explicit relation values and checks character ownership', async () => {
  const { parseReviewIds, workMatches } = await import('../src/lib/article-review.ts');
  assert.equal(parseReviewIds({ coser: '1' }), null);
  assert.equal(parseReviewIds({ coser: '1', work: '', character: null }), null);
  assert.deepEqual(parseReviewIds({ coser: '1', work: '2', character: null, status: 'PUBLISHED' }),
    { coserId: 1n, workId: 2n, characterId: null });
  assert.equal(workMatches(2n, { workId: 3n }), false);
  assert.equal(workMatches(null, { workId: null }), true);
  assert.equal(workMatches(null, null), false);
});

test('only an explicit publication request changes article status', async () => {
  const { reviewUpdate } = await import('../src/lib/article-review.ts');
  const ids = { coserId: 1n, workId: null, characterId: null };
  for (const flag of [undefined, false, 'true', 'false']) assert.deepEqual(reviewUpdate(ids, flag), ids);
  assert.deepEqual(reviewUpdate(ids, true), { ...ids, status: 'PUBLISHED' });
});
