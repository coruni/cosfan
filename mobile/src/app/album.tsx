import { TouchableRipple, ActivityIndicator } from "react-native-paper";
import { useCallback, useEffect, useRef, useState, memo } from "react";
import {
  FlatList,
  Text,
  View,
  StyleSheet,
  useWindowDimensions,
} from "react-native";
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
} from "react-native-gesture-handler";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useSession } from "../session";
import { AlbumActions } from "../AlbumActions";
import { Header, ui } from "../ui";
import { load, url, type AlbumData, type Photo } from "../api";

const Frame = memo(function Frame({
  photo,
  width,
  active,
  hd,
  zoomed,
  onZoom,
  onToggle,
}: {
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
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [previewError, setPreviewError] = useState(false);
  const pinch = usePinchGesture({
    enabled: active,
    onUpdate: (e) => {
      "worklet";
      scale.value = Math.max(1, Math.min(5, scale.value * e.scaleChange));
    },
    onDeactivate: () => {
      "worklet";
      scheduleOnRN(onZoom, scale.value > 1);
    },
  });
  const tap = useTapGesture({
    enabled: active,
    numberOfTaps: 2,
    onActivate: (e) => {
      "worklet";
      const next = scale.value > 1 ? 1 : 2.5;
      scale.value = next;
      x.value = (width / 2 - e.x) * (next - 1);
      y.value = (height.value / 2 - e.y) * (next - 1);
      scheduleOnRN(onZoom, next > 1);
    },
  });
  const pan = usePanGesture({
    enabled: zoomed,
    onUpdate: (e) => {
      "worklet";
      const dx = ((scale.value - 1) * width) / 2,
        dy = ((scale.value - 1) * height.value) / 2;
      x.value = Math.max(-dx, Math.min(dx, x.value + e.changeX));
      y.value = Math.max(-dy, Math.min(dy, y.value + e.changeY));
    },
  });
  const single = useTapGesture({
    enabled: active,
    onActivate: () => {
      "worklet";
      scheduleOnRN(onToggle);
    },
  });
  const taps = useExclusiveGestures(tap, single);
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
      style={{ width, overflow: "hidden" }}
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
              onLoad={() => setLoaded(true)}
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
                onLoad={() => {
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
  return (
    <Reader
      key={String(account?.user?.id) + "-" + String(account?.user?.isMember)}
    />
  );
}
function Reader() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { width } = useWindowDimensions();
  const [album, setAlbum] = useState<AlbumData>();
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [index, setIndex] = useState(0);
  const [hd, setHd] = useState(-1);
  const [immersive, setImmersive] = useState(false);
  const toggle = useCallback(() => setImmersive((v) => !v), []);
  const [zoom, setZoom] = useState(false);
  const strip = useRef<FlatList<Photo>>(null);
  const list = useRef<FlatList<Photo>>(null);
  const images = album?.images;
  useEffect(() => {
    const c = new AbortController();
    load<AlbumData>("id=" + encodeURIComponent(id), c.signal)
      .then((a) => {
        if (!a.images.length && !a.locked) throw Error();
        if (!c.signal.aborted) setAlbum(a);
      })
      .catch(() => {
        if (!c.signal.aborted) setError(true);
      });
    return () => c.abort();
  }, [id, retry]);
  useEffect(() => {
    if (!images?.length) return;
    strip.current?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
    const timer = setTimeout(() => {
      setHd(index);
      const next = images[index + 2];
      if (next) void Image.prefetch(url(next.preview), "disk").catch(() => {});
    }, 260);
    return () => clearTimeout(timer);
  }, [index, images]);
  function jump(i: number) {
    setZoom(false);
    setIndex(i);
    list.current?.scrollToIndex({ index: i, animated: false });
  }
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: "#08090b" }}>
      {!immersive && (
        <Header
          title={album?.title || "图集"}
          right={
            <Text style={s.count}>
              {images?.length ? index + 1 + " / " + images.length : ""}
            </Text>
          }
        />
      )}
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
          <FlatList
            key={width}
            ref={list}
            data={images}
            keyExtractor={(_, i) => String(i)}
            horizontal
            pagingEnabled
            scrollEnabled={!zoom}
            showsHorizontalScrollIndicator={false}
            initialScrollIndex={index}
            initialNumToRender={1}
            windowSize={3}
            maxToRenderPerBatch={2}
            getItemLayout={(_, i) => ({
              length: width,
              offset: i * width,
              index: i,
            })}
            onMomentumScrollEnd={(e) =>
              setIndex(
                Math.max(
                  0,
                  Math.min(
                    images.length - 1,
                    Math.round(e.nativeEvent.contentOffset.x / width),
                  ),
                ),
              )
            }
            renderItem={({ item, index: i }) => (
              <Frame
                photo={item}
                width={width}
                active={i === index}
                hd={i === index && hd === i}
                zoomed={zoom && i === index}
                onZoom={setZoom}
                onToggle={toggle}
              />
            )}
          />
          {zoom && !immersive && (
            <Text style={s.action} onPress={() => setZoom(false)}>
              还原大小
            </Text>
          )}
          {!immersive && (
            <FlatList
              ref={strip}
              initialScrollIndex={index}
              style={{ flexGrow: 0, height: 78 }}
              data={images}
              horizontal
              initialNumToRender={5}
              maxToRenderPerBatch={3}
              windowSize={3}
              keyExtractor={(_, i) => String(i)}
              getItemLayout={(_, i) => ({
                length: 60,
                offset: 60 * i,
                index: i,
              })}
              renderItem={({ item, index: i }) => (
                <TouchableRipple
                  onPress={() => jump(i)}
                  style={{
                    width: 54,
                    marginRight: 6,
                    height: 70,
                    borderRadius: 18,
                    overflow: "hidden",
                  }}
                >
                  <Image
                    source={url(item.thumb)}
                    priority="low"
                    recyclingKey={item.thumb}
                    cachePolicy="memory-disk"
                    style={[s.thumb, i === index && { borderColor: "#ffb0c8" }]}
                  />
                </TouchableRipple>
              )}
            />
          )}
        </>
      )}
      {album && !zoom && !immersive && (
        <AlbumActions
          id={id}
          album={album}
          index={index}
          update={setAlbum}
          reload={() => setRetry((n) => n + 1)}
        />
      )}
    </SafeAreaView>
  );
}
const s = StyleSheet.create({
  count: { color: "#b7b8c2", marginLeft: 12, fontVariant: ["tabular-nums"] },
  action: {
    color: "#ffabc0",
    padding: 16,
    textAlign: "center",
    fontWeight: "600",
  },
  thumb: {
    width: 54,
    height: 70,
    borderWidth: 2,
    borderColor: "transparent",
    borderRadius: 18,
  },
});
