// Use only the URLs returned for this viewer, including any blurred previews.
export async function cachePhotos(
  photos: readonly { src: string; preview: string }[],
  signal: AbortSignal,
  store: (path: string) => Promise<boolean>,
  progress: (done: number, failed: number) => void,
) {
  let cursor = 0;
  let done = 0;
  let failed = 0;
  const pending = new Map<string, Promise<boolean>>();
  async function worker() {
    while (!signal.aborted && cursor < photos.length) {
      const photo = photos[cursor++];
      let ok = true;
      for (const path of new Set([photo.src, photo.preview])) {
        if (signal.aborted) return;
        if (!path) continue;
        const task = pending.get(path) ?? store(path).catch(() => false);
        pending.set(path, task);
        if (!(await task)) ok = false;
      }
      if (signal.aborted) return;
      if (!ok || !photo.src) failed++;
      progress(++done, failed);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
}
