import { useEffect, useState, useRef, useCallback, memo } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  Text,
  TextInput,
  View,
  StyleSheet,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Image } from "expo-image";
import { router } from "expo-router";
import Storage from "@react-native-async-storage/async-storage";
import { load, url, type Card } from "../api";

const Tile = memo(function Tile({
  item,
  saved,
  toggle,
}: {
  item: Card;
  saved: boolean;
  toggle: (item: Card) => void;
}) {
  return (
    <View style={{ width: "48.6%", marginBottom: 22 }}>
      <Pressable
        onPress={() =>
          router.push({ pathname: "/album", params: { id: item.id } })
        }
      >
        <Image
          style={s.cover}
          source={url(item.cover)}
          recyclingKey={item.id}
          cachePolicy="memory-disk"
        />
        <Text numberOfLines={2} style={s.title}>
          {item.title}
        </Text>
        <Text numberOfLines={1} style={s.meta}>
          {item.name || "图集"} · {item.count} 张
        </Text>
      </Pressable>
      <Pressable
        accessibilityLabel={saved ? "取消收藏" : "收藏"}
        onPress={() => toggle(item)}
        style={s.heart}
      >
        <Text style={{ fontSize: 21, color: saved ? "#ff91ac" : "white" }}>
          {saved ? "♥" : "♡"}
        </Text>
      </Pressable>
    </View>
  );
});

export default function Home() {
  const [tab, setTab] = useState("最新");
  const [saved, setSaved] = useState<Card[]>([]);
  const [ready, setReady] = useState(false);
  const toggle = useCallback(
    (item: Card) => {
      if (ready)
        setSaved((cards) =>
          cards.some((i) => i.id === item.id)
            ? cards.filter((i) => i.id !== item.id)
            : [item, ...cards],
        );
    },
    [ready],
  );
  const [text, setText] = useState("");
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Card[]>([]);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState("loading");
  const list = useRef<FlatList<Card>>(null);
  const local = tab === "收藏";
  useEffect(() => {
    Storage.getItem("saved")
      .then((v) => {
        if (v) setSaved(JSON.parse(v));
      })
      .catch(() => {})
      .finally(() => setReady(true));
  }, []);
  useEffect(() => {
    if (ready) Storage.setItem("saved", JSON.stringify(saved)).catch(() => {});
  }, [saved, ready]);
  useEffect(() => {
    if (local) return;
    const c = new AbortController();
    load<{ items: Card[]; more: boolean }>(
      "page=" +
        page +
        "&sort=" +
        (tab === "热门" ? "hot" : "new") +
        "&q=" +
        encodeURIComponent(q),
      c.signal,
    )
      .then((data) => {
        if (c.signal.aborted) return;
        setItems((old) =>
          page === 1
            ? data.items
            : [
                ...old,
                ...data.items.filter((i) => !old.some((o) => o.id === i.id)),
              ],
        );
        setState(data.more ? "more" : "end");
      })
      .catch(() => {
        if (!c.signal.aborted) setState("error");
      });
    return () => c.abort();
  }, [page, q, tab, refresh, local]);
  function reset(next: string, query: string) {
    list.current?.scrollToOffset({ offset: 0, animated: false });
    setPage(1);
    setTab(next);
    setQ(query);
    setText(query);
    setItems([]);
    setState("loading");
    setRefresh((r) => r + 1);
  }
  return (
    <SafeAreaView
      style={{ flex: 1, paddingHorizontal: 16 }}
      edges={["top", "left", "right"]}
    >
      <View style={s.row}>
        <Text style={s.logo}>
          Cosfan<Text style={s.accent}>.</Text>
        </Text>
        {["最新", "热门", "收藏"].map((t) => (
          <Pressable key={t} hitSlop={8} onPress={() => reset(t, "")}>
            <Text style={[s.title, tab === t ? s.accent : s.meta]}>{t}</Text>
          </Pressable>
        ))}
      </View>
      <TextInput
        style={s.search}
        placeholder="搜索图集、角色或 Coser"
        placeholderTextColor="#979aa8"
        value={text}
        maxLength={80}
        onChangeText={setText}
        returnKeyType="search"
        onSubmitEditing={() => reset(local ? "最新" : tab, text.trim())}
      />
      <FlatList
        ref={list}
        data={local ? saved : items}
        numColumns={2}
        columnWrapperStyle={{ justifyContent: "space-between" }}
        keyExtractor={(i) => i.id}
        initialNumToRender={4}
        windowSize={5}
        maxToRenderPerBatch={3}
        refreshing={!local && page === 1 && state === "loading"}
        onRefresh={() => reset(tab, q)}
        onEndReachedThreshold={0.7}
        onEndReached={() => {
          if (!local && state === "more") {
            setState("loading");
            setPage(page + 1);
          }
        }}
        renderItem={({ item }) => {
          const found = saved.some((i) => i.id === item.id);
          return <Tile item={item} saved={found} toggle={toggle} />;
        }}
        ListEmptyComponent={
          local || state === "end" ? (
            <Text style={s.meta}>
              {local ? "点封面上的 ♡ 收藏图集" : "没有找到公开图集"}
            </Text>
          ) : undefined
        }
        ListFooterComponent={
          local ? undefined : state === "error" ? (
            <Text
              style={s.title}
              onPress={() => {
                setState("loading");
                setRefresh((r) => r + 1);
              }}
            >
              加载失败，点此重试
            </Text>
          ) : state === "loading" ? (
            <ActivityIndicator />
          ) : undefined
        }
      />
    </SafeAreaView>
  );
}
const s = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 20,
    paddingVertical: 16,
  },
  logo: {
    fontSize: 30,
    fontWeight: "900",
    letterSpacing: -1,
    color: "white",
    flex: 1,
  },
  accent: { color: "#ff91ac" },
  meta: { color: "#a5a6b4", marginTop: 5, fontSize: 13 },
  title: {
    fontWeight: "600",
    color: "#f5f4fa",
    fontSize: 15,
    lineHeight: 21,
    marginTop: 8,
  },
  search: {
    backgroundColor: "#23242c",
    color: "white",
    paddingHorizontal: 16,
    height: 46,
    borderRadius: 15,
    marginBottom: 18,
  },
  cover: {
    aspectRatio: 0.75,
    width: "100%",
    backgroundColor: "#24252d",
    borderRadius: 15,
  },
  heart: {
    position: "absolute",
    right: 8,
    top: 8,
    backgroundColor: "#1119",
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
});
