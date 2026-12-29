import { Site } from "../Site";
import { useState } from "react";
import { Linking, Text, View } from "react-native";
import { router } from "expo-router";
import { Page, Button, Field, Segments, useAction, ui } from "../ui";
import { request, url } from "../api";
import { useSession } from "../session";
export default function Auth() {
  const { legacy } = useSession();
  return legacy ? (
    <Page title="账户" scroll={false}>
      <Site path="/login" />
    </Page>
  ) : (
    <NativeScreen />
  );
}
function NativeScreen() {
  const { account, refresh } = useSession();
  const [mode, choose] = useState("登录");
  const [form, update] = useState<Record<string, string>>({});
  const { busy, run, feedback } = useAction();
  const login = mode === "登录",
    reg = mode === "注册";
  const field = (key: string, label: string, secret = false) => (
    <Field
      accessibilityLabel={label}
      placeholder={label}
      secureTextEntry={secret}
      value={form[key] || ""}
      keyboardType={key === "email" ? "email-address" : "default"}
      onChangeText={(v) => update({ ...form, [key]: v })}
    />
  );
  function submit() {
    void run(async () => {
      if (!login && form.password !== form.confirmPassword)
        throw Error("两次输入的密码不一致");
      await request(login ? "login" : reg ? "register" : "reset", form);
      if (!reg && !login) {
        feedback("密码已重置，请重新登录");
        choose("登录");
        update({});
        return;
      }
      await refresh();
      if (router.canGoBack()) router.back();
      else router.replace("/me");
    });
  }
  return (
    <Page title="账户">
      <Text style={[ui.title, { fontSize: 34, marginVertical: 16 }]}>
        Foode<Text style={ui.link}>.</Text>
      </Text>
      <Segments
        labels={
          account?.registration === false
            ? ["登录", "找回密码"]
            : ["登录", "注册", "找回密码"]
        }
        active={mode}
        onSelect={(t) => {
          choose(t);
          update({});
        }}
      />
      {login ? (
        field("account", "用户名或邮箱")
      ) : (
        <>
          {reg && field("username", "用户名（3–20 个字符）")}
          {field("email", "邮箱")}
          {(!reg || account?.verifyEmail !== false) && (
            <>
              {field("code", "邮箱验证码")}
              <Button
                soft
                busy={busy}
                text="发送验证码"
                onPress={() =>
                  run(async () => {
                    const r = await request("code", {
                      type: reg ? "register" : "reset",
                      email: form.email,
                    });
                    feedback(r.message || "请查收邮件");
                  })
                }
              />
            </>
          )}
          {reg &&
            account?.invite !== false &&
            field(
              "inviteCode",
              account?.inviteRequired ? "邀请码" : "邀请码（选填）",
            )}
        </>
      )}
      {field("password", login ? "密码" : "新密码（至少 6 位）", true)}
      {!login && field("confirmPassword", "再次输入密码", true)}
      <Button text={mode} onPress={submit} busy={busy} />
      <View style={ui.row}>
        <Text
          style={ui.link}
          onPress={() => Linking.openURL(url("/user-agreement"))}
        >
          用户协议
        </Text>
        <Text
          style={ui.link}
          onPress={() => Linking.openURL(url("/privacy-policy"))}
        >
          隐私政策
        </Text>
      </View>
    </Page>
  );
}
