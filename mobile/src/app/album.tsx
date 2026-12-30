import { preferences, prefetch } from "../offline";
import {
  Button,
  Dialog,
  Portal,
  TextInput,
  ActivityIndicator,
} from "react-native-paper";
import { useCallback, useEffect, useRef, useState, memo } from "react";
import { FlatList, Text, View, StyleSheet } from "react-native";
import Storage from "@react-native-async-storage/async-storage";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import { Image } from "expo-image";
import {
  GestureDetector,
  usePanGesture,
  useExclusiveGestures,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
  useLongPressGesture,
} from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useSession } from "../session";
import { AlbumActions } from "../AlbumActions";
import { Header, ui } from "../ui";
import { request, base, load, url, type AlbumData, type Photo } from "../api";
import { useAlbumCache } from "../useAlbumCache";

const Frame = memo(function Frame({
  photo,
  width,
  active,
  hd,
  zoomed,
  onZoom,
  onToggle,
  onShortcut,
  doubleLike,
}: {
  doubleLike: boolean;
  onShortcut: (action: string) => void;
  photo: Photo;
  width: number;
  active: boolean;
  hd: boolean;
  zoomed: boolean;
  onZoom: (value: boolean) => void;
  onToggle: () => void;
}) {
  const scale = useSharedValue(1),
    x = useSharedValue(0),
    y = useSharedValue(0);
  const height = useSharedValue(0);
  const ratio = useSharedValue(0);
  function move(next: number, tx: number, ty: number) {
    "worklet";
    const h = height.value;
    const wFit = ratio.value ? Math.min(width, h * ratio.value) : width;
    const hFit = ratio.value ? Math.min(h, width / ratio.value) : h;
    const dx = Math.max(0, (wFit * next - width) / 2);
    const dy = Math.max(0, (hFit * next - h) / 2);
    x.value = Math.max(-dx, Math.min(dx, tx));
    y.value = Math.max(-dy, Math.min(dy, ty));
    scale.value = next;
  }
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [previewError, setPreviewError] = useState(false);
  const pinch = usePinchGesture({
    enabled: active,
    onUpdate: (e) => {
      "worklet";
      const next = Math.max(1, Math.min(5, scale.value * e.scaleChange));
      const delta = next / scale.value - 1;
      move(
        next,
        x.value + (width / 2 + x.value - e.focalX) * delta,
        y.value + (height.value / 2 + y.value - e.focalY) * delta,
      );
    },
    onDeactivate: () => {
      "worklet";
      if (scale.value < 1.05) move(1, 0, 0);
      scheduleOnRN(onZoom, scale.value > 1);
    },
  });
  const tap = useTapGesture({
    enabled: active,
    numberOfTaps: 2,
    maxDistance: 8,
    maxDelay: 240,
    maxDuration: 230,
    onActivate: (e) => {
      "worklet";
      if (doubleLike && scale.value === 1) {
        scheduleOnRN(onShortcut, "like");
        return;
      }
      const next = scale.value > 1 ? 1 : 2.5;
      move(
        next,
        (width / 2 - e.x) * (next - 1),
        (height.value / 2 - e.y) * (next - 1),
      );
      scheduleOnRN(onZoom, next > 1);
    },
  });
  const pan = usePanGesture({
    enabled: zoomed,
    onUpdate: (e) => {
      "worklet";
      if (e.numberOfPointers === 1)
        move(scale.value, x.value + e.changeX, y.value + e.changeY);
    },
  });
  const single = useTapGesture({
    maxDistance: 8,
    maxDuration: 230,
    enabled: active,
    onActivate: () => {
      "worklet";
      scheduleOnRN(onToggle);
    },
  });
  const hold = useLongPressGesture({
    enabled: active,
    onActivate: () => {
      "worklet";
      scheduleOnRN(onShortcut, "menu");
    },
  });
  const taps = useExclusiveGestures(hold, tap, single);
  const gestures = useSimultaneousGestures(taps, pinch, pan);
  const transform = useAnimatedStyle(() => ({
    transform: [
      { translateX: x.value },
      { translateY: y.value },
      { scale: scale.value },
    ],
  }));
  useEffect(() => {
    if (!zoomed) {
      scale.set(1);
      x.set(0);
      y.set(0);
    }
  }, [zoomed, scale, x, y]);
  return (
    <View
      style={{ width, flex: 1, overflow: "hidden" }}
      onLayout={(e) => height.set(e.nativeEvent.layout.height)}
    >
      {!loaded && !previewError && (
        <ActivityIndicator color="#ffb0c8" style={StyleSheet.absoluteFill} />
      )}
      <GestureDetector gesture={gestures}>
        <Animated.View style={{ flex: 1 }}>
          <Animated.View style={[StyleSheet.absoluteFill, transform]}>
            <Image
              key={"preview" + attempt}
              source={url(photo.preview)}
              style={StyleSheet.absoluteFill}
              contentFit="contain"
              cachePolicy="memory-disk"
              priority={active ? "high" : "normal"}
              onLoad={({ source }) => {
                ratio.set(source.width / source.height);
                setLoaded(true);
              }}
              onError={() => setPreviewError(true)}
            />
            {hd && photo.preview !== photo.src && (
              <Image
                key={attempt}
                source={url(photo.src)}
                style={StyleSheet.absoluteFill}
                contentFit="contain"
                cachePolicy="disk"
                priority="high"
                transition={100}
                onError={() => setFailed(true)}
                onLoad={({ source }) => {
                  ratio.set(source.width / source.height);
                  setPreviewError(false);
                  setLoaded(true);
                }}
              />
            )}
          </Animated.View>
        </Animated.View>
      </GestureDetector>
      {(failed || previewError) && (
        <Text
          style={s.action}
          onPress={() => {
            setFailed(false);
            setPreviewError(false);
            setAttempt((n) => n + 1);
          }}
        >
          图片加载失败 · 重试
        </Text>
      )}
    </View>
  );
});

export default function Album() {
  const { account } = useSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  return (
    <Reader
      id={id}
      progressKey={`reading:${base}:${account?.user?.id ?? "guest"}:${id}`}
      key={JSON.stringify([
        id,
        account?.user?.id,
        account?.user?.isMember,
        account?.prefs?.nsfwView,
      ])}
    />
  );
}
const modeKey = "album-reading-mode";
const modes = ["左滑", "右滑", "上下滚动"] as const;

function Reader({ id, progressKey }: { id: string; progressKey: string }) {
  const [{ width, height }, setSize] = useState({ width: 0, height: 0 });
  const [mode, setMode] = useState<(typeof modes)[number]>("左滑");
  const vertical = mode === "上下滚动";
  const extent = vertical ? height : width;
  useEffect(() => {
    let active = true;
    Storage.getItem(modeKey)
      .then((value) => {
        const saved = modes.find((m) => m === value);
        if (active && saved) setMode(saved);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);
  const [album, setAlbum] = useState<AlbumData>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [index, setIndex] = useState(0);
  const [hd, setHd] = useState(-1);
  const [immersive, setImmersive] = useState(false);
  const swiping = useRef(false);
  const toggle = useCallback(() => {
    if (!swiping.current) setImmersive((v) => !v);
  }, []);
  const [zoom, setZoom] = useState(false);
  const [page, setPage] = useState<string | null>(null);
  const previous = useRef(0);
  const list = useRef<FlatList<Photo>>(null);
  const images = album?.images;
  const shortcutRef = useRef<((action: string) => void) | null>(null);
  const onShortcut = useCallback(
    (action: string) => shortcutRef.current?.(action),
    [],
  );
  const [doubleLike, setDoubleLike] = useState(false);
  useEffect(() => {
    void preferences().then((p) => setDoubleLike(p.like));
  }, []);
  const cache = useAlbumCache(id, album);
  useEffect(() => {
    const c = new AbortController();
    Promise.all([
      load<AlbumData>("id=" + encodeURIComponent(id), c.signal),
      Storage.getItem(progressKey).catch(() => null),
    ])
      .then(([a, saved]) => {
        if (!a.images.length && !a.locked) throw Error();
        if (c.signal.aborted) return;
        const last = a.progress ? a.progress - 1 : Number(saved);
        if (Number.isInteger(last) && last > 0 && last < a.images.length) {
          setIndex(last);
        }
        setAlbum(a);
      })
      .catch(() => {
        if (!c.signal.aborted) setError(true);
      });
    return () => c.abort();
  }, [id, retry, progressKey]);
  useEffect(() => {
    if (!images?.length) return;
    const direction = index < previous.current ? -1 : 1;
    previous.current = index;
    const timer = setTimeout(() => {
      setHd(index);
      if (index > 0)
        void Storage.setItem(progressKey, String(index)).catch(() => {});
      else if (!album?.locked)
        void Storage.removeItem(progressKey).catch(() => {});
      const next = images[index + 2 * direction];
      if (next) void prefetch(next.preview).catch(() => {});
    }, 180);
    return () => clearTimeout(timer);
  }, [index, images, progressKey, album?.locked]);
  useEffect(() => {
    if (!images?.length || album?.locked || progressKey.includes(":guest:"))
      return;
    const timer = setTimeout(
      () =>
        void request("community", {
          action: "progress",
          id,
          page: index + 1,
        }).catch(() => {}),
      650,
    );
    return () => clearTimeout(timer);
  }, [index, images, album?.locked, id, progressKey]);
  const valid =
    !!images &&
    Number(page) >= 1 &&
    Number(page) <= images.length &&
    Number.isInteger(Number(page));
  function jump() {
    if (!valid) return;
    const i = Number(page) - 1;
    setPage(null);
    setZoom(false);
    setIndex(i);
    list.current?.scrollToIndex({ index: i, animated: false });
  }
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: "#08090b" }}>
      <View style={{ flex: 1 }} onLayout={(e) => setSize(e.nativeEvent.layout)}>
        {!images ? (
          error ? (
            <Text
              style={s.action}
              onPress={() => {
                setError(false);
                setRetry((n) => n + 1);
              }}
            >
              图集暂不可用 · 重试
            </Text>
          ) : (
            <ActivityIndicator />
          )
        ) : !images.length ? (
          <View style={{ flex: 1, justifyContent: "center", padding: 24 }}>
            <Text style={ui.title}>会员专享图集</Text>
          </View>
        ) : (
          <>
            {extent > 0 && (
              <FlatList
                key={mode + extent}
                ref={list}
                data={images}
                keyExtractor={(item, i) => i + ":" + item.src}
                horizontal={!vertical}
                inverted={mode === "右滑"}
                showsVerticalScrollIndicator={false}
                onTouchStart={() => {
                  swiping.current = false;
                }}
                onScrollBeginDrag={() => {
                  swiping.current = true;
                }}
                pagingEnabled
                scrollEnabled={!zoom}
                showsHorizontalScrollIndicator={false}
                initialScrollIndex={index}
                initialNumToRender={1}
                windowSize={3}
                maxToRenderPerBatch={2}
                getItemLayout={(_, i) => ({
                  length: extent,
                  offset: i * extent,
                  index: i,
                })}
                onMomentumScrollEnd={(e) =>
                  setIndex(
                    Math.max(
                      0,
                      Math.min(
                        images.length - 1,
                        Math.round(
                          e.nativeEvent.contentOffset[vertical ? "y" : "x"] /
                            extent,
                        ),
                      ),
                    ),
                  )
                }
                renderItem={({ item, index: i }) => (
                  <View style={{ width, height }}>
                    <Frame
                      photo={item}
                      width={width}
                      active={i === index}
                      hd={i === index && hd === i}
                      zoomed={zoom && i === index}
                      onZoom={setZoom}
                      onToggle={toggle}
                      onShortcut={onShortcut}
                      doubleLike={doubleLike}
                    />
                  </View>
                )}
              />
            )}
          </>
        )}
        {!immersive && (
          <View style={[s.bar, { top: 0 }]}>
            <Header
              title={album?.title || "图集"}
              right={
                images?.length ? (
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Button
                      compact
                      accessibilityLabel={"切换翻页方式，当前" + mode}
                      onPress={() => {
                        const next =
                          modes[(modes.indexOf(mode) + 1) % modes.length];
                        setZoom(false);
                        setMode(next);
                        void Storage.setItem(modeKey, next).catch(() => {});
                      }}
                    >
                      {mode}
                    </Button>
                    <Button
                      mode="contained-tonal"
                      labelStyle={{ marginVertical: 6, fontSize: 13 }}
                      compact
                      accessibilityLabel="跳转到指定图片"
                      onPress={() => setPage("")}
                    >
                      {index + 1} / {images.length}
                    </Button>
                  </View>
                ) : undefined
              }
            />
          </View>
        )}
        {zoom && !immersive && (
          <Button
            style={[s.bar, { bottom: 12, alignSelf: "center" }]}
            onPress={() => setZoom(false)}
          >
            还原大小
          </Button>
        )}
        <Portal>
          <Dialog visible={page !== null} onDismiss={() => setPage(null)}>
            <Dialog.Title>跳转到第几张？</Dialog.Title>
            <Dialog.Content>
              <TextInput
                mode="outlined"
                label={`1 – ${images?.length ?? 0}`}
                value={page ?? ""}
                keyboardType="number-pad"
                onChangeText={setPage}
                onSubmitEditing={jump}
              />
            </Dialog.Content>
            <Dialog.Actions>
              <Button onPress={() => setPage(null)}>取消</Button>
              <Button disabled={!valid} onPress={jump}>
                跳转
              </Button>
            </Dialog.Actions>
          </Dialog>
        </Portal>
        {album && !zoom && !immersive && (
          <View style={[s.bar, { bottom: 0 }]}>
            <AlbumActions
              id={id}
              album={album}
              cache={cache}
              shortcutRef={shortcutRef}
              index={index}
              update={setAlbum}
              reload={() => setRetry((n) => n + 1)}
            />
          </View>
        )}
      </View>
    </SafeAreaView>
  );
}
const s = StyleSheet.create({
  bar: {
    position: "absolute",
    backgroundColor: "#161215df",
    borderRadius: 32,
    marginHorizontal: 6,
    marginVertical: 2,
    left: 0,
    right: 0,
    paddingHorizontal: 6,
  },
  action: {
    backgroundColor: "#20171bee",
    borderRadius: 28,
    position: "absolute",
    top: "55%",
    alignSelf: "center",
    color: "#ffabc0",
    padding: 16,
    textAlign: "center",
    fontWeight: "600",
  },
});
