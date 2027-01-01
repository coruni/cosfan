import { useColors } from "./theme";
import { useSession } from "./session";
import {
  Searchbar,
  ActivityIndicator,
  IconButton,
  Card as PaperCard,
  Button as PaperButton,
} from "react-native-paper";
import { useEffect, useState, useRef, useCallback, memo } from "react";
import { FlatList, Text, View, StyleSheet } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Image } from "expo-image";

import { Header, Segments } from "./ui";
import { router, useFocusEffect } from "expo-router";
import Storage from "@react-native-async-storage/async-storage";
import { load, url, savedKey, type Card } from "./api";

const Tile = memo(function Tile({
  item,
  saved,
  toggle,
}: {
  item: Card;
  saved: boolean;
  toggle: (item: Card) => void;
}) {
  const colors = useColors();
  const s = useStyles();
  const [broken, setBroken] = useState(false);
  const [attempt, retry] = useState(0);
  return (
    <View
      style={{
        width: "48.6%",
        marginBottom: 9,
        overflow: "hidden",
        borderRadius: 26,
      }}
    >
      <PaperCard
        mode="contained"
        style={{
          overflow: "hidden",
          borderRadius: 26,
          backgroundColor: colors.card,
        }}
        onPress={() =>
          router.push({ pathname: "/album", params: { id: item.id } })
        }
      >
        <View style={s.cover}>
          <Image
            style={StyleSheet.absoluteFill}
            key={attempt}
            onError={() => setBroken(true)}
            source={url(item.cover)}
            recyclingKey={item.id + ":" + item.cover}
            cachePolicy="memory-disk"
          />
          {broken && (
            <PaperButton
              icon="refresh"
              textColor={colors.primary}
              onPress={() => {
                setBroken(false);
                retry((v) => v + 1);
              }}
            >
              重新加载
            </PaperButton>
          )}
        </View>
        <View style={{ paddingHorizontal: 10, paddingBottom: 9 }}>
          <Text numberOfLines={2} style={s.title}>
            {item.title}
          </Text>
          <Text numberOfLines={1} style={s.meta}>
            {item.vip ? "VIP · " : ""}
            {item.name || "图集"} · {item.count} 张
          </Text>
        </View>
      </PaperCard>
      <IconButton
        accessibilityLabel={saved ? "取消本机收藏" : "收藏到本机"}
        icon={saved ? "bookmark" : "bookmark-outline"}
        iconColor={saved ? colors.primaryForeground : "white"}
        containerColor={saved ? colors.primary : "#121212a8"}
        size={19}
        style={{
          position: "absolute",
          right: 2,
          top: 2,
          borderRadius: 24,
          overflow: "hidden",
        }}
        onPress={() => toggle(item)}
      />
    </View>
  );
});
type GalleryProps = {
  scope?: string;
  refId?: string;
  title?: string;
  offline?: boolean;
};
export default function Gallery(props: GalleryProps) {
  const { account } = useSession();
  const key = account?.user
    ? savedKey + ":" + account.user.id + ":" + String(account.prefs?.nsfwView)
    : savedKey;
  return <GalleryGrid {...props} key={key} storageKey={key} />;
}
function GalleryGrid({
  storageKey,
  scope,
  refId,
  title,
  offline = false,
}: GalleryProps & { storageKey: string }) {
  const colors = useColors();
  const s = useStyles();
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
  const local = offline;
  useFocusEffect(
    useCallback(() => {
      Storage.getItem(storageKey)
        .then((v) => {
          if (v) setSaved(JSON.parse(v));
        })
        .catch(() => {})
        .finally(() => setReady(true));
    }, [storageKey]),
  );
  useEffect(() => {
    if (ready)
      Storage.setItem(storageKey, JSON.stringify(saved)).catch(() => {});
  }, [saved, ready, storageKey]);
  useEffect(() => {
    if (local) return;
    const c = new AbortController();
    load<{ items: Card[]; more: boolean }>(
      "page=" +
        page +
        "&sort=" +
        (tab === "热门" ? "hot" : "new") +
        "&q=" +
        encodeURIComponent(q) +
        (scope
          ? "&scope=" +
            encodeURIComponent(scope) +
            "&ref=" +
            encodeURIComponent(refId || "")
          : ""),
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
  }, [page, q, tab, refresh, local, scope, refId]);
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
      style={{ flex: 1, paddingHorizontal: 12 }}
      edges={offline ? [] : ["top", "left", "right"]}
    >
      {!local && (
        <>
          <Header
            title={title || "Foode"}
            back={!!title}
            right={
              <IconButton
                accessibilityLabel="会员中心"
                icon="crown-outline"
                iconColor={colors.primary}
                size={22}
                onPress={() => router.push("/vip")}
              />
            }
          />
          <Searchbar
            placeholder="搜索图集、角色或 Coser"
            value={text}
            onChangeText={setText}
            maxLength={80}
            returnKeyType="search"
            onClearIconPress={() => reset(tab, "")}
            onSubmitEditing={() => reset(tab, text.trim())}
            inputStyle={{ minHeight: 36, fontSize: 14, paddingVertical: 0 }}
            style={{
              height: 36,
              marginBottom: 7,
              borderRadius: 32,
              overflow: "hidden",
            }}
          />
          <View style={{ marginBottom: 9 }}>
            <Segments
              labels={["最新", "热门"]}
              active={tab}
              onSelect={(v) => reset(v, q)}
            />
          </View>
        </>
      )}
      <FlatList
        ref={list}
        data={local ? saved : items}
        numColumns={2}
        columnWrapperStyle={{ justifyContent: "space-between" }}
        keyExtractor={(i) => i.id}
        initialNumToRender={4}
        windowSize={5}
        maxToRenderPerBatch={3}
        refreshing={
          !local && page === 1 && items.length > 0 && state === "loading"
        }
        onRefresh={local ? undefined : () => reset(tab, q)}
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
              {local ? "点封面右上角的书签保存到本机" : "没有找到图集"}
            </Text>
          ) : undefined
        }
        ListFooterComponent={
          local ? undefined : state === "error" ? (
            <View>
              <Text style={s.title} onPress={() => router.push("/offline")}>
                查看离线图集
              </Text>
              <Text
                style={s.title}
                onPress={() => {
                  setState("loading");
                  setRefresh((r) => r + 1);
                }}
              >
                加载失败，点此重试
              </Text>
            </View>
          ) : state === "loading" ? (
            <ActivityIndicator />
          ) : undefined
        }
      />
    </SafeAreaView>
  );
}
const useStyles = () => {
  const colors = useColors();
  return StyleSheet.create({
    meta: { color: colors.mutedForeground, marginTop: 3, fontSize: 13 },
    title: {
      fontWeight: "600",
      color: colors.foreground,
      fontSize: 15,
      lineHeight: 21,
      marginTop: 6,
    },
    cover: {
      aspectRatio: 0.75,
      width: "100%",
      backgroundColor: colors.muted,
      borderRadius: 24,
      overflow: "hidden",
      justifyContent: "center",
      alignItems: "center",
    },
  });
};
