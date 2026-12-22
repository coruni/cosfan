export interface GalleryFile {
  file: File;
  path: string;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareNames(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function orderGalleryFiles(items: GalleryFile[]): File[] {
  return items
    .filter(({ file }) => file.size > 0 && file.type.toLowerCase() !== 'image/gif' && !/\.gif$/i.test(file.name) && (
      file.type.startsWith('image/') || /\.(?:jpe?g|png|webp|avif|bmp|tiff?|heic|heif|ico|svg)$/i.test(file.name)
    ))
    .map(({ file, path }) => {
      const directories = path.split('/').filter(Boolean);
      directories.pop();
      return { file, directories };
    })
    .sort((a, b) => {
      const sharedDepth = Math.min(a.directories.length, b.directories.length);
      for (let i = 0; i < sharedDepth; i++) {
        const comparison = compareNames(a.directories[i], b.directories[i]);
        if (comparison) return comparison;
      }
      return a.directories.length - b.directories.length || compareNames(a.file.name, b.file.name);
    })
    .map(({ file }) => file);
}

async function readEntry(entry: FileSystemEntry, parent: string, output: GalleryFile[]): Promise<void> {
  const path = parent ? `${parent}/${entry.name}` : entry.name;
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    output.push({ file, path });
  } else if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // A directory reader can return multiple pages, even for a single folder.
    while (true) {
      const children = await new Promise<FileSystemEntry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (children.length === 0) break;
      for (const child of children) await readEntry(child, path, output);
    }
  }
}

/** Capture drag data during drop, keeping the actual directory reads in the upload queue. */
export function captureGalleryDrop(transfer: DataTransfer) {
  const items = Array.from(transfer.items)
    .filter(item => item.kind === 'file')
    .map(item => {
      const entry = item.webkitGetAsEntry?.();
      return { entry, file: entry ? null : item.getAsFile() };
    });
  const fallback = Array.from(transfer.files);
  const folderNames = new Set(items.flatMap(({ entry }) => entry?.isDirectory ? [entry.name] : []));
  for (const file of fallback) {
    const separator = file.webkitRelativePath?.indexOf('/') ?? -1;
    if (separator > 0) folderNames.add(file.webkitRelativePath.slice(0, separator));
  }
  const [folderName = ''] = folderNames;
  const folderTitle = folderNames.size === 1 ? folderName.trim().replace(/_web$/i, '').trimEnd() : '';

  async function readFiles(): Promise<GalleryFile[]> {
    if (!items.some(({ entry, file }) => entry || file)) {
      return fallback.map(file => ({ file, path: file.webkitRelativePath || file.name }));
    }
    const files: GalleryFile[] = [];
    for (const { entry, file } of items) {
      if (entry) await readEntry(entry, '', files);
      else if (file) files.push({ file, path: file.webkitRelativePath || file.name });
    }
    return files;
  }

  return { folderTitle, readFiles };
}

/** Keep folder uploads bounded while retaining their original processing order. */
export function* galleryUploadBatches(files: File[]): Generator<File[]> {
  const byteLimit = 48 * 1024 * 1024;
  let batch: File[] = [];
  let bytes = 0;
  for (const file of files) {
    if (batch.length && (batch.length >= 36 || bytes + file.size > byteLimit)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += file.size;
  }
  if (batch.length) yield batch;
}
