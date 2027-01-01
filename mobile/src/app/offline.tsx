import { useCallback, useState } from "react";
import { FlatList, View, Text } from "react-native";
import { Image } from "expo-image";
import { File } from "expo-file-system";
import { router, useFocusEffect } from "expo-router";
import { Page, Button, LinkButton, Panel, Row, useUi, useAction } from "../ui";
import { listAlbums } from "../offline";

export default function Offline() {
  const ui = useUi();
  const { feedback, run } = useAction();
  const [rows, setRows] = useState(listAlbums);
  useFocusEffect(
    useCallback(() => {
      setRows(listAlbums());
    }, []),
  );
  return (
    <Page
      title="离线图集"
      scroll={false}
      right={
        <LinkButton onPress={() => router.push("/settings")}>
          存储设置
        </LinkButton>
      }
    >
      <FlatList
        data={rows}
        contentContainerStyle={ui.body}
        keyExtractor={(a) => a.dir.uri}
        ListHeaderComponent={
          <Text style={ui.muted}>
            {rows.length} 套 ·{" "}
            {(rows.reduce((sum, a) => sum + a.bytes, 0) / 1048576).toFixed(1)}{" "}
            MB · 无需联网
          </Text>
        }
        ListEmptyComponent={
          <Panel style={ui.box}>
            <Text style={ui.label}>还没有离线图集</Text>
            <Text style={ui.muted}>
              打开公开图集，在「更多」中选择「保存到离线图集」。仅添加书签不会下载图片。
            </Text>
            <Button text="浏览图集" onPress={() => router.navigate("/")} />
          </Panel>
        }
        renderItem={({ item: a }) => (
          <Panel style={ui.box}>
            <View style={ui.row}>
              <Image
                source={{ uri: new File(a.dir, "0.webp").uri }}
                style={{ width: 68, height: 88, borderRadius: 14 }}
              />
              <View style={{ flex: 1 }}>
                <Row
                  title={a.title}
                  onPress={() =>
                    router.push({
                      pathname: "/album",
                      params: { id: a.id, local: "1" },
                    })
                  }
                />
                <Text style={ui.muted}>
                  {a.count} 张 · {(a.bytes / 1048576).toFixed(1)} MB
                </Text>
              </View>
            </View>
            <LinkButton
              onPress={() =>
                feedback("移除离线副本？", a.title, [
                  { text: "取消" },
                  {
                    text: "移除",
                    onPress: () =>
                      run(async () => {
                        if (a.dir.exists) a.dir.delete();
                        setRows(listAlbums());
                      }),
                  },
                ])
              }
            >
              移除副本
            </LinkButton>
          </Panel>
        )}
      />
    </Page>
  );
}
