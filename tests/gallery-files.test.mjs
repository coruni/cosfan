import assert from 'node:assert/strict';
import test from 'node:test';
import { captureGalleryDrop, galleryUploadBatches, orderGalleryFiles } from '../src/scripts/gallery-files.ts';

const image = name => new File(['image'], name, { type: 'image/png' });

test('gallery order keeps nested directory groups together', () => {
  const paths = ['Set 10/1.png', 'Set 2/Part 10/1.png', 'Set 2/10.png', 'Set 2/Part 2/20.png',
    'Set 2/2.png', 'Set 2/Part 2/3.png', '4.png', 'Set 10/readme.txt'];
  const items = paths.map(path => ({
    path,
    file: path.endsWith('.png') ? new File([path], path.split('/').at(-1)) : new File(['text'], 'readme.txt'),
  }));
  assert.deepEqual(orderGalleryFiles(items), [6, 4, 2, 5, 3, 1, 0].map(index => items[index].file));
});

test('dropped directory is read to the end of every entry page', async () => {
  const entry = name => ({ name, isFile: true, file: callback => callback(image(name)) });
  const directory = (name, pages) => ({
    name, isDirectory: true, createReader: () => ({ readEntries: callback => callback(pages.shift() ?? []) }),
  });
  const root = directory('Root', [[directory('Nested', [[entry('10.png')], [entry('2.png')]])], [entry('5.png')]]);
  const read = captureGalleryDrop({ items: [{ kind: 'file', webkitGetAsEntry: () => root }], files: [] });
  const files = await read();
  assert.deepEqual(files.map(({ path }) => path), ['Root/Nested/10.png', 'Root/Nested/2.png', 'Root/5.png']);
  assert.deepEqual(orderGalleryFiles(files).map(file => file.name), ['5.png', '2.png', '10.png']);
});

test('upload batches maintain the supplied order', () => {
  const files = Array.from({ length: 73 }, (_, i) => image(`${i}.png`));
  const batches = [...galleryUploadBatches(files)];
  assert.deepEqual(batches.map(batch => batch.length), [36, 36, 1]);
  assert.deepEqual(batches.flat(), files);
});
