import { useAppearance, modes } from "../theme";

import { useState, useCallback } from "react";
import { View, Text, Linking } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Image } from "expo-image";
import Storage from "@react-native-async-storage/async-storage";
import {
  Page,
  Segments,
  Button,
  Field,
  Row,
  Panel,
  useUi,
  useAction,
} from "../ui";
import { base, url } from "../api";
import {
  listAlbums,
  trimAlbums,
  prefKey,
  preferences,
  defaults,
} from "../offline";

export default function Settings() {
  const ui = useUi();
  const appearance = useAppearance();
  const { run, feedback } = useAction();
  const [rows, setRows] = useState(listAlbums);
  const [options, setOptions] = useState(defaults);
  const [custom, setCustom] = useState("");

  useFocusEffect(
    useCallback(() => {
      setRows(listAlbums());
      void preferences()
        .then(setOptions)
        .catch(() => feedback("无法读取设备偏好"));
    }, [feedback]),
  );
  function change(next: Partial<typeof defaults>) {
    const apply = () =>
      run(async () => {
        const updated = { ...options, ...next };
        await Storage.setItem(prefKey, JSON.stringify(updated));
        setOptions(updated);
        if (next.mb) {
          trimAlbums(next.mb);
          setRows(listAlbums());
        }
      });
    if (next.mb && rows.reduce((n, a) => n + a.bytes, 0) > next.mb * 1048576)
      feedback("降低离线额度？", "超出额度的图集将从本机移除。", [
        { text: "取消" },
        { text: "继续", onPress: apply },
      ]);
    else void apply();
  }
  return (
    <Page title="系统设置">
      <Text style={ui.label}>外观</Text>
      <Segments
        labels={modes}
        active={appearance.mode}
        onSelect={(value) => run(() => appearance.change(value))}
      />
      <Text style={ui.label}>阅读与存储</Text>
      <Panel style={ui.box}>
        <Text style={ui.title}>
          {(rows.reduce((n, a) => n + a.bytes, 0) / 1048576).toFixed(1)} /{" "}
          {options.mb} MB
        </Text>
        <Text style={ui.muted}>
          仅保存公开图集预览。超出额度会移除旧图集，降低额度前请确认已保存的图集。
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
        <Field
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
        <Row
          icon="images-outline"
          title="管理离线图集"
          onPress={() => router.push("/offline")}
        />
      </Panel>
      <Panel style={ui.box}>
        <Row
          title="清理临时图片缓存"
          note="保留离线图集"
          onPress={() =>
            run(async () => {
              const results = await Promise.all([
                Image.clearDiskCache(),
                Image.clearMemoryCache(),
              ]);
              feedback(
                results.every(Boolean)
                  ? "已清理图片缓存"
                  : "部分缓存未能清理，请稍后重试",
              );
            })
          }
        />
        <Row
          title="隐私政策"
          onPress={() => Linking.openURL(url("/privacy-policy"))}
        />
        <Row
          title="用户协议"
          onPress={() => Linking.openURL(url("/user-agreement"))}
        />
        <Text style={ui.muted}>{base}</Text>
      </Panel>
    </Page>
  );
}
