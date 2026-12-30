import { setPush } from "../push";
import { launchImageLibraryAsync } from "expo-image-picker";
import { Panel, Page, Field, Button, Row, ui, useAction } from "../ui";
import { Site } from "../Site";
import { Switch } from "react-native-paper";
import { useState } from "react";
import { Text, View, Linking } from "react-native";
import { router } from "expo-router";
import { Image } from "expo-image";

import { useSession } from "../session";
import { base, request, url } from "../api";
export default function Settings() {
  const { legacy } = useSession();
  return legacy ? (
    <Page title="设置" scroll={false}>
      <Site path="/settings" />
    </Page>
  ) : (
    <NativeScreen />
  );
}
function NativeScreen() {
  const { account, refresh } = useSession(),
    u = account?.user;
  const [nickname, setName] = useState(u?.nickname || ""),
    [bio, setBio] = useState(u?.description || ""),
    [avatar, setAvatar] = useState(u?.avatar || "");
  const prefs = account?.prefs || {};
  const { run, busy, feedback } = useAction();
  const [password, setPassword] = useState<Record<string, string>>({});
  function choosePhoto() {
    void run(async () => {
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images"],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.85,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      if ((asset.fileSize || 0) > 8 * 1024 * 1024)
        throw Error("请选择小于 8 MB 的图片");
      const form = new FormData();
      // Native FormData reads file URIs directly. DOM typings only accept Blob.
      form.append("file", {
        uri: asset.uri,
        type: asset.mimeType || "image/jpeg",
        name: asset.fileName || "avatar.jpg",
      } as unknown as Blob);
      const uploaded = await request<{ url: string }>("avatar", form);
      setAvatar(uploaded.url);
      feedback("头像已上传，请保存资料");
    });
  }
  function save(path: string, data: object) {
    void run(async () => {
      const result = await request(path, data);
      await refresh();
      feedback(result.message || "已保存");
    });
  }
  return (
    <Page title="设置">
      {u && (
        <>
          <Text style={ui.label}>个人资料</Text>
          <View style={ui.row}>
            <Image
              source={url(avatar)}
              style={{ height: 72, width: 72, borderRadius: 36 }}
            />
            <Button
              soft
              text="从相册选择头像"
              busy={busy}
              onPress={choosePhoto}
            />
          </View>{" "}
          <Field placeholder="昵称" value={nickname} onChangeText={setName} />
          <Field
            placeholder="个人简介"
            value={bio}
            onChangeText={setBio}
            multiline
          />
          <Button
            busy={busy}
            text="保存资料"
            onPress={() => save("profile", { nickname, bio, avatar })}
          />
          <Panel style={ui.box}>
            {Object.entries({
              enableSystemNotification: "系统通知",
              enableCommentNotification: "评论通知",
              enableLikeNotification: "点赞通知",
              nsfwView: "显示敏感内容",
            }).map(([key, label]) => (
              <View key={key} style={ui.row}>
                <Text style={[ui.label, { flex: 1 }]}>{label}</Text>
                <Switch
                  disabled={busy}
                  value={!!prefs[key]}
                  onValueChange={(value) =>
                    run(async () => {
                      const next = { ...prefs, [key]: value };
                      await request(
                        key === "nsfwView" ? "sensitive" : "notifications",
                        key === "nsfwView" ? { nsfwView: value } : next,
                      );
                      const current = await refresh();
                      if (current?.prefs?.[key] !== value)
                        throw Error("设置未同步，请刷新账户后重试");
                    })
                  }
                />
              </View>
            ))}
          </Panel>
          <Text style={ui.label}>修改密码</Text>
          {Object.entries({
            oldPassword: "当前密码",
            newPassword: "新密码",
            confirmPassword: "确认新密码",
          }).map(([key, label]) => (
            <Field
              key={key}
              secureTextEntry
              placeholder={label}
              value={password[key] || ""}
              onChangeText={(v) => setPassword({ ...password, [key]: v })}
            />
          ))}
          <Button
            busy={busy}
            text="更新密码"
            soft
            onPress={() =>
              run(async () => {
                await request("password", password);
                setPassword({});
                await refresh();
                feedback("密码已更新");
              })
            }
          />
        </>
      )}
      <Panel style={ui.box}>
        <Row
          title="清理图片缓存"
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
      {u ? (
        <>
          <Row
            icon="notifications-outline"
            title="关注更新推送"
            onPress={() =>
              feedback("关注更新推送", "仅接收已关注的 Coser 更新", [
                { text: "取消" },
                {
                  text: "关闭",
                  onPress: () =>
                    run(async () => {
                      await setPush(false);
                      feedback("已关闭");
                    }),
                },
                {
                  text: "开启",
                  onPress: () =>
                    run(async () => {
                      await setPush(true);
                      feedback("已开启");
                    }),
                },
              ])
            }
          />
          <Button
            busy={busy}
            text="退出登录"
            soft
            onPress={() =>
              feedback("退出当前账户？", "", [
                { text: "取消" },
                {
                  text: "退出",
                  onPress: () =>
                    run(async () => {
                      await setPush(false).catch(() => {});
                      await request("logout", {});
                      await refresh();
                      router.dismissAll();
                      router.replace("/me");
                    }),
                },
              ])
            }
          />
        </>
      ) : (
        <Button text="登录" onPress={() => router.push("/auth")} />
      )}
    </Page>
  );
}
