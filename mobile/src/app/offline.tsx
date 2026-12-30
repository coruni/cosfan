import { useState, useEffect } from "react";
import {
  View,
  Text,
  TextInput,
  FlatList,
  useWindowDimensions,
} from "react-native";
import Storage from "@react-native-async-storage/async-storage";
import { Image } from "expo-image";
import { File } from "expo-file-system";
import { Page, Button, Row, Panel, ui } from "../ui";
import {
  listAlbums,
  trimAlbums,
  prefKey,
  preferences,
  defaults,
} from "../offline";
export default function Offline() {
  const [rows, setRows] = useState(listAlbums);
  const [selected, select] = useState<(typeof rows)[number]>();
  const [options, setOptions] = useState(defaults);
  const [custom, setCustom] = useState("");
  const { height } = useWindowDimensions();
  useEffect(() => {
    void preferences().then(setOptions);
  }, []);
  async function change(next: Partial<typeof defaults>) {
    const updated = { ...options, ...next };
    await Storage.setItem(prefKey, JSON.stringify(updated));
    setOptions(updated);
    if (next.mb) {
      trimAlbums(next.mb);
      setRows(listAlbums());
    }
  }
  if (selected)
    return (
      <Page title={selected.title} scroll={false}>
        <Button text="返回离线列表" onPress={() => select(undefined)} />
        <FlatList
          data={Array.from({ length: selected.count }, (_, i) => i)}
          renderItem={({ item }) => (
            <Image
              contentFit="contain"
              style={{ width: "100%", height: height * 0.75 }}
              source={{ uri: new File(selected.dir, item + ".webp").uri }}
            />
          )}
        />
      </Page>
    );
  return (
    <Page title="离线图集与偏好">
      <Panel style={ui.box}>
        <Text style={ui.title}>
          {(rows.reduce((n, a) => n + a.bytes, 0) / 1048576).toFixed(1)} /{" "}
          {options.mb} MB
        </Text>
        <Text style={ui.muted}>
          仅保存公开图集预览。超出额度会移除旧图集，系统也可能回收缓存。
        </Text>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {[500, 1024, 3072].map((mb) => (
            <Button
              key={mb}
              text={mb === 500 ? "500 MB" : mb / 1024 + " GB"}
              soft={mb !== options.mb}
              onPress={() => void change({ mb })}
            />
          ))}
        </View>
        <TextInput
          style={ui.title}
          keyboardType="number-pad"
          placeholder="自定义 MB（100–20000）"
          value={custom}
          onChangeText={setCustom}
        />
        {/^\d+$/.test(custom) && +custom >= 100 && +custom <= 20000 && (
          <Button
            text="应用额度"
            onPress={() => void change({ mb: +custom })}
          />
        )}
        <Row
          icon="wifi-outline"
          title="仅 Wi-Fi 预加载"
          note={options.wifi ? "开" : "关"}
          onPress={() => void change({ wifi: !options.wifi })}
        />
        <Row
          icon="heart-outline"
          title="双击图片"
          note={options.like ? "点赞" : "缩放"}
          onPress={() => void change({ like: !options.like })}
        />
      </Panel>
      {rows.map((a) => (
        <Panel key={a.id} style={ui.box}>
          <Row
            icon="images-outline"
            title={a.title}
            note={a.count + " 张 · " + (a.bytes / 1048576).toFixed(1) + " MB"}
            onPress={() => select(a)}
          />
          <Button
            soft
            text="移除离线副本"
            onPress={() => {
              a.dir.delete();
              setRows(listAlbums());
            }}
          />
        </Panel>
      ))}
    </Page>
  );
}
