import Constants from "expo-constants";

import { LinkButton, Panel, Page, Row, Button, ui, State } from "../../ui";

import { Linking, Text, View } from "react-native";
import { Image } from "expo-image";
import { router } from "expo-router";
import { useSession } from "../../session";
import { url } from "../../api";
export default function Me() {
  const { account, error, refresh, legacy } = useSession(),
    u = account?.user;
  const records = (kind: string) =>
    router.push({ pathname: "/records", params: { kind } });
  if (legacy)
    return (
      <Page title="我的" back={false}>
        <Panel style={ui.box}>
          <Text style={ui.label}>Foode 账户</Text>
          <Text style={ui.muted}>当前站点使用站内网页管理账户和会员。</Text>
          <Button
            text="登录 / 个人中心"
            onPress={() => router.push("/website?page=profile")}
          />
        </Panel>
        <Panel style={ui.box}>
          <Row
            icon="diamond-outline"
            title="会员中心"
            onPress={() => router.push("/vip")}
          />
          <Row
            icon="star-outline"
            title="任务与关注"
            onPress={() => router.push("/website?page=hub")}
          />
          <Row
            icon="mail-outline"
            title="消息与积分"
            onPress={() => router.push("/website?page=center")}
          />
          <Row
            icon="settings-outline"
            title="设置"
            onPress={() => router.push("/settings")}
          />
        </Panel>
        <Button soft text="刷新账户" onPress={refresh} />
      </Page>
    );
  return (
    <Page
      title="我的"
      back={false}
      right={
        <LinkButton onPress={() => router.push("/settings")}>设置</LinkButton>
      }
    >
      {error ? (
        <State error={error} retry={refresh} />
      ) : !account ? (
        <State />
      ) : null}
      <Panel style={ui.box}>
        {u ? (
          <View style={ui.row}>
            <Image
              source={url(u.avatar || "/logo.png")}
              style={{
                width: 62,
                height: 62,
                borderRadius: 31,
                backgroundColor: "#353543",
              }}
            />
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={ui.title}>{u.nickname || u.username}</Text>
              <Text style={ui.muted}>{u.email || "ID " + u.id}</Text>
            </View>
            <LinkButton onPress={() => router.push("/settings")}>
              编辑
            </LinkButton>
          </View>
        ) : (
          <>
            <Text style={ui.label}>同步你的图集和浏览记录</Text>
            <Button text="登录 / 注册" onPress={() => router.push("/auth")} />
          </>
        )}
        {u && (
          <View style={ui.row}>
            <Text style={ui.muted}>积分 {u.points}</Text>
            <Text style={ui.muted}>余额 ¥{u.wallet}</Text>
          </View>
        )}
      </Panel>
      <Panel style={[ui.box, { backgroundColor: "#332b27" }]}>
        <Text style={[ui.title, { color: "#f7d299" }]}>
          {u?.isMember ? "VIP 会员" : "Foode VIP"}
        </Text>
        <Text style={ui.muted}>
          {u?.isMember
            ? u.membershipEndDate
              ? "有效期至 " + u.membershipEndDate.slice(0, 10)
              : "永久会员"
            : "查看会员图集和可用套餐"}
        </Text>
        <Button
          text={u?.isMember ? "管理会员" : "会员中心"}
          soft
          onPress={() => router.push("/vip")}
        />
      </Panel>
      {u && (
        <Panel style={ui.box}>
          <Row
            icon="star-outline"
            title="任务与关注"
            onPress={() => router.push("/website?page=hub")}
          />
          <Row
            icon="mail-outline"
            title="消息中心"
            note={u.unread ? String(u.unread) + " 未读" : undefined}
            onPress={() => records("messages")}
          />
          <Row
            icon="receipt-outline"
            title="我的订单"
            onPress={() => records("orders")}
          />
          <Row
            icon="sparkles-outline"
            title="积分明细"
            onPress={() => records("points")}
          />
          <Row
            icon="gift-outline"
            title="领取积分"
            onPress={() => records("activities")}
          />
          {account?.invite && (
            <Row
              icon="ticket-outline"
              title="邀请码"
              onPress={() => records("invites")}
            />
          )}
          <Row
            icon="flag-outline"
            title="举报记录"
            onPress={() => records("reports")}
          />
        </Panel>
      )}
      <Row
        icon="cloud-download-outline"
        title="离线图集与偏好"
        onPress={() => router.push("/offline")}
      />
      {account?.version &&
        account.download?.startsWith("https://") &&
        account.version.localeCompare(
          Constants.expoConfig?.version || "0",
          undefined,
          { numeric: true },
        ) > 0 && (
          <Button
            text={"升级到 " + account.version}
            onPress={() => void Linking.openURL(account.download!)}
          />
        )}
      <Button text="刷新账户" soft onPress={refresh} />
    </Page>
  );
}
