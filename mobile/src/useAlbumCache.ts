import { archive } from "./offline";
import { Image } from "expo-image";
import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { type AlbumData, url } from "./api";
import { cachePhotos } from "./cachePhotos";
import { useFeedback } from "./theme";

export function useAlbumCache(id: string, album?: AlbumData) {
  const images = album?.images;
  const job = useRef<AbortController | null>(null);
  const feedback = useFeedback();
  const [status, setStatus] = useState({ running: false, done: 0, failed: 0 });
  const stop = useCallback(() => {
    job.current?.abort();
    job.current = null;
    setStatus((prev) => (prev.running ? { ...prev, running: false } : prev));
  }, []);
  useFocusEffect(useCallback(() => stop, [stop]));

  async function start() {
    if (!album || !images?.length || job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setStatus({ running: true, done: 0, failed: 0 });
    try {
      let failures = 0;
      await cachePhotos(
        album.offline
          ? images.map(({ preview }) => ({ src: preview, preview }))
          : images,
        controller.signal,
        async (path) => {
          const uri = url(path);
          if (!/^https?:\/\//i.test(uri)) return false;
          if (await Image.getCachePathAsync(uri).catch(() => null)) return true;
          if (controller.signal.aborted) return false;
          return Image.prefetch(uri, "disk");
        },
        (done, failed) => {
          failures = failed;
          setStatus({ running: true, done, failed });
          if (done === images.length && (!album.offline || failed)) {
            feedback(
              failed
                ? `${failed} 张缓存失败，可在更多中重试`
                : `已缓存 ${done} 张图片`,
            );
          }
        },
      );
      if (album.offline && !failures && !controller.signal.aborted) {
        await archive(id, album, controller.signal);
        feedback("已保存到离线图集");
      }
    } catch {
      if (!controller.signal.aborted) {
        setStatus((prev) => ({ ...prev, failed: prev.failed || 1 }));
        feedback("离线保存失败，请检查额度和网络");
      }
    } finally {
      if (job.current === controller) stop();
    }
  }
  return { ...status, start, stop };
}
