import { Portal, Modal, TouchableRipple } from "react-native-paper";
import { type ComponentProps, useState } from "react";
import { View, Text, ScrollView, Share } from "react-native";
import { router } from "expo-router";
import Icon from "@expo/vector-icons/MaterialCommunityIcons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useSession } from "./session";
import { RippleClip, ui, pink, Button, Row, useAction } from "./ui";
import { type AlbumData, request, url } from "./api";
type Props = {
  id: string;
  album: AlbumData;
  index: number;
  update: (a: AlbumData) => void;
  reload: () => void;
};
export function AlbumActions({ id, album, index, update, reload }: Props) {
  const { account, refresh, legacy } = useSession();
  const [shown, show] = useState(false);
  const { run, busy, feedback } = useAction();
  const { bottom } = useSafeAreaInsets();
  const photo = album.images[index];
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
        {action("dots-horizontal", "更多", () => show(true))}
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
