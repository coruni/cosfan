import { Directory, File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import Storage from "@react-native-async-storage/async-storage";
import * as Network from "expo-network";
import { base, url, type AlbumData } from "./api";

const root = new Directory(Paths.cache, "foode-public");
export const prefKey = "foode-cache-options";
export const defaults = { mb: 500, wifi: true, like: false };
export const preferences = async (): Promise<typeof defaults> => ({
  ...defaults,
  ...JSON.parse((await Storage.getItem(prefKey)) || "{}"),
});
export async function prefetch(path: string) {
  const prefs = await preferences();
  if (
    !prefs.wifi ||
    (await Network.getNetworkStateAsync()).type ===
      Network.NetworkStateType.WIFI
  )
    await Image.prefetch(url(path), "disk");
}
type Entry = {
  id: string;
  title: string;
  count: number;
  bytes: number;
  when: number;
  dir: Directory;
};
export function listAlbums(): Entry[] {
  if (!root.exists) return [];
  return root
    .list()
    .flatMap((dir) => {
      if (!(dir instanceof Directory)) return [];
      try {
        const info = JSON.parse(new File(dir, "info.json").textSync());
        return info.base === base ? [{ ...info, dir }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.when - a.when);
}
export function trimAlbums(mb: number) {
  let used = 0;
  for (const a of listAlbums()) {
    if (used + a.bytes > mb * 1048576) a.dir.delete();
    else used += a.bytes;
  }
}
export async function archive(
  id: string,
  album: AlbumData,
  signal: AbortSignal,
) {
  if (!album.offline || !/^\d+$/.test(id)) return;
  const { mb } = await preferences();
  const when = Date.now();
  const dir = new Directory(root, id + "-" + when);
  dir.create({ intermediates: true });
  try {
    let bytes = 0;
    for (const [i, p] of album.images.entries()) {
      const path = await Image.getCachePathAsync(url(p.preview));
      if (!path || signal.aborted) throw Error();
      const file = new File(path);
      bytes += file.size;
      if (!file.size || bytes > mb * 1048576) throw Error();
      file.copy(new File(dir, i + ".webp"));
    }
    new File(dir, "info.json").write(
      JSON.stringify({
        id,
        base,
        title: album.title,
        count: album.images.length,
        bytes,
        when,
      }),
    );
    for (const a of listAlbums())
      if (a.id === id && a.when !== when) a.dir.delete();
    trimAlbums(mb);
  } catch (e) {
    if (dir.exists) dir.delete();
    throw e;
  }
}
