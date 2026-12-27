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

test('quick review separates inferred work, ambiguous names, missing fields and conflicts', async () => {
  const { reviewMetadata } = await import('../src/lib/article-review.ts');
  const row = { coser: 1, work: 2, character: 3, parent: 2, parentName: '作品甲' };
  const character = { id: '3', name: '角色甲', workId: '2', workName: '作品甲' };
  const matches = matchTitleRelations('角色甲', [], [character]);
  const full = { ...matches, coser: { id: '1', name: '作者甲' } };
  assert.deepEqual(reviewMetadata(row, full).map(r => r.state), ['match', 'match', 'match']);
  const ambiguous = matchTitleRelations('角色甲', [], [character, { ...character, id: '5', workId: '4' }]);
  assert.equal(reviewMetadata(row, ambiguous)[2].state, 'unknown');
  const issues = reviewMetadata({ ...row, coser: null, work: 4 }, full);
  assert.match(issues[0].label, /未填写.*作者甲/);
  assert.match(issues[1].label, /作品甲/);
  assert.match(issues[2].label, /所属作品.*作品甲/);
  assert.equal(reviewMetadata({ ...row, work: 4 }, {})[2].state, 'issue');
});
