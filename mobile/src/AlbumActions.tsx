import { Portal, Modal, TouchableRipple } from "react-native-paper";
import { useEffect, type ComponentProps, useState } from "react";
import { View, Text, ScrollView, Share } from "react-native";
import { router } from "expo-router";
import Icon from "@expo/vector-icons/MaterialCommunityIcons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession } from "./session";
import { RippleClip, ui, pink, Button, Row, useAction } from "./ui";
import { type AlbumData, request, url } from "./api";
import type { useAlbumCache } from "./useAlbumCache";
type Props = {
  shortcutRef: React.RefObject<((action: string) => void) | null>;
  id: string;
  album: AlbumData;
  cache: ReturnType<typeof useAlbumCache>;
  index: number;
  update: (a: AlbumData) => void;
  reload: () => void;
};
export function AlbumActions({
  shortcutRef,
  id,
  album,
  cache,
  index,
  update,
  reload,
}: Props) {
  const { account, refresh, legacy } = useSession();
  const [shown, show] = useState(false);
  const { run, busy, feedback } = useAction();
  const { bottom } = useSafeAreaInsets();
  const photo = album.images[index];
  const total = album.images.length;
  function cacheAction() {
    if (cache.running) {
      cache.stop();
      return;
    }
    show(false);
    feedback(
      "缓存当前可看的 " + total + " 张图片？",
      album.offline
        ? "公开预览将保存到离线图集，离开当前页会停止缓存。"
        : "会使用网络流量和设备空间，建议连接 Wi-Fi。离开图集会停止缓存，再次打开仍需联网验证权限。",
      [
        { text: "取消" },
        { text: "开始缓存", onPress: () => void cache.start() },
      ],
    );
  }
  function auth() {
    if (account?.user) return true;
    show(false);
    router.push("/auth");
    return false;
  }
  function toggle(action: "like" | "favorite") {
    if (!auth()) return;
    void run(async () => {
      const r = await request<{ active: boolean; count: number }>("engage", {
        action,
        articleId: id,
      });
      update(
        action === "like"
          ? { ...album, liked: r.active, likes: r.count }
          : { ...album, favorited: r.active },
      );
    });
  }
  useEffect(() => {
    shortcutRef.current = (action) => {
      if (action === "menu") show(true);
      else if (!busy && !album.liked) toggle("like");
    };
    return () => {
      shortcutRef.current = null;
    };
  });
  function redeem() {
    if (!auth()) return;
    show(false);
    feedback(
      "兑换这套图集？",
      "将扣除 " +
        album.cost +
        " 积分，当前有 " +
        account?.user?.points +
        " 积分。",
      [
        { text: "取消" },
        {
          text: "确认兑换",
          onPress: () =>
            run(async () => {
              await request("community", {
                action: "redeemGallery",
                id,
                cost: album.cost,
              });
              show(false);
              await refresh();
              reload();
            }),
        },
      ],
    );
  }
  function action(
    icon: ComponentProps<typeof Icon>["name"],
    label: string,
    onPress: () => void,
    selected = false,
  ) {
    return (
      <RippleClip flex={1}>
        <TouchableRipple
          accessibilityLabel={label}
          rippleColor="#ffffff20"
          style={{
            minHeight: 48,
            borderRadius: 28,
            overflow: "hidden",
            alignItems: "center",
            justifyContent: "center",
            gap: 1,
          }}
          onPress={onPress}
        >
          <View style={{ alignItems: "center", gap: 1 }}>
            <Icon name={icon} color={selected ? pink : "#eadddf"} size={20} />
            <Text style={{ color: selected ? pink : "#eadddf", fontSize: 12 }}>
              {label}
            </Text>
          </View>
        </TouchableRipple>
      </RippleClip>
    );
  }
  if (legacy)
    return (
      <View style={[ui.row, { marginVertical: 0, gap: 4 }]}>
        {action("message-text-outline", "详情与评论", () =>
          router.push("/website?page=article&id=" + id),
        )}
        {action("download-outline", "下载", () =>
          router.push("/download?id=" + id),
        )}
        {!!total &&
          action(
            "cloud-download-outline",
            cache.running ? "停止缓存" : "缓存图片",
            cacheAction,
          )}
        {action("share-outline", "分享", () =>
          run(async () => {
            await Share.share({
              message: album.title + " " + url("/article/" + id),
            });
          }),
        )}
      </View>
    );
  return (
    <>
      {!!album.locked && (
        <Button
          text={
            "预览 " +
            album.images.length +
            " / " +
            album.total +
            " 张 · 解锁图集"
          }
          onPress={() => show(true)}
        />
      )}
      <View style={[ui.row, { marginVertical: 0, gap: 4 }]}>
        {action(
          album.liked ? "heart" : "heart-outline",
          album.likes ? String(album.likes) : "点赞",
          () => toggle("like"),
          album.liked,
        )}
        {action(
          album.favorited ? "bookmark" : "bookmark-outline",
          album.favorited ? "已收藏" : "云收藏",
          () => toggle("favorite"),
          album.favorited,
        )}
        {action("comment-outline", "评论" + (album.comments || ""), () =>
          router.push("/comments?id=" + id),
        )}
        {action(
          "dots-horizontal",
          cache.running ? `${cache.done}/${total}` : "更多",
          () => show(true),
        )}
      </View>
      <Portal>
        <Modal
          visible={shown}
          onDismiss={() => show(false)}
          style={{ justifyContent: "flex-end", marginBottom: 0 }}
          contentContainerStyle={[
            ui.box,
            {
              maxHeight: "85%",
              paddingBottom: bottom + 18,
              borderBottomLeftRadius: 0,
              borderBottomRightRadius: 0,
            },
          ]}
        >
          <View
            style={{
              alignSelf: "center",
              width: 34,
              height: 4,
              borderRadius: 4,
              backgroundColor: "#a19199",
            }}
          />
          <ScrollView contentContainerStyle={{ gap: 8 }}>
            {album.nextId && (
              <Row
                icon="arrow-forward-outline"
                title="下一套图集"
                onPress={() => {
                  show(false);
                  router.replace("/album?id=" + album.nextId);
                }}
              />
            )}
            <Text style={ui.label}>{album.title}</Text>
            {!!album.summary && <Text style={ui.muted}>{album.summary}</Text>}
            {album.locked && (
              <Button
                text="开通 VIP"
                onPress={() => {
                  show(false);
                  router.push("/vip");
                }}
              />
            )}
            {album.locked && !!album.cost && album.cost > 0 && (
              <Button
                soft
                text={album.cost + " 积分兑换"}
                busy={busy}
                onPress={redeem}
              />
            )}
            {!!photo?.imageId && (
              <Row
                title="查看本张原图"
                icon="image-outline"
                onPress={() =>
                  run(async () => {
                    const result = await request<{ url: string }>("original", {
                      articleId: id,
                      imageId: photo.imageId,
                    });
                    update({
                      ...album,
                      images: album.images.map((p, i) =>
                        i === index
                          ? {
                              src: result.url,
                              preview: result.url,
                              thumb: p.thumb,
                            }
                          : p,
                      ),
                    });
                    show(false);
                  })
                }
              />
            )}
            {!!total && (
              <Row
                title={
                  cache.running
                    ? "停止缓存"
                    : cache.failed
                      ? "重试缓存"
                      : cache.done === total
                        ? "重新检查缓存"
                        : album.locked
                          ? "缓存预览图片"
                          : "缓存图集图片"
                }
                icon={
                  cache.running
                    ? "stop-circle-outline"
                    : "cloud-download-outline"
                }
                note={
                  cache.running
                    ? `${cache.done}/${total}`
                    : cache.failed
                      ? `${cache.failed} 张失败`
                      : cache.done === total
                        ? "已缓存"
                        : cache.done
                          ? `已暂停 ${cache.done}/${total}`
                          : `${total} 张`
                }
                onPress={cacheAction}
              />
            )}
            {!album.locked && !!album.downloads && (
              <Row
                title="下载资源"
                icon="download-outline"
                onPress={() => {
                  show(false);
                  router.push("/download?id=" + id);
                }}
              />
            )}
            <Row
              title="分享图集链接"
              icon="share-outline"
              onPress={() => {
                show(false);
                void Share.share({
                  message: album.title + " " + url("/article/" + id),
                });
              }}
            />
            <Row
              title="举报图集"
              icon="flag-outline"
              onPress={() => {
                show(false);
                router.push("/report?target=article&id=" + id);
              }}
            />
          </ScrollView>
        </Modal>
      </Portal>
    </>
  );
}
