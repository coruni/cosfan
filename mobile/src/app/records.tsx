import {
  LinkButton,
  Panel,
  Page,
  useUi,
  Footer,
  useAction,
  useList,
} from "../ui";

import { Text, FlatList } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { request } from "../api";
import { useSession } from "../session";

import { plans } from "./vip";
const titles: Record<string, string> = {
  messages: "消息中心",
  orders: "我的订单",
  activities: "积分活动",
  points: "积分明细",
  invites: "我的邀请码",
  reports: "举报记录",
};
const states: Record<string, string> = {
  PENDING: "待处理",
  PAID: "已支付",
  CANCELLED: "已取消",
  CLOSED: "已关闭",
  RESOLVED: "已处理",
  REJECTED: "已驳回",
  REFUNDED: "已退款",
};
type Entry = {
  id?: string;
  orderNo?: string;
  plan?: string;
  status?: string;
  amount?: number;
  name?: string;
  title?: string;
  content?: string;
  code?: string;
  usedAt?: string;
  isRead?: boolean;
  reason?: string;
  points?: number;
  createdAt?: string;
};
export default function Records() {
  const ui = useUi();
  const { kind } = useLocalSearchParams<{ kind: string }>();
  const route = Object.hasOwn(titles, kind) ? kind : "messages";
  const data = useList<Entry>(route),
    { run, feedback } = useAction(),
    { refresh } = useSession();
  function act(action: string, id?: string) {
    void run(async () => {
      const r = await request("community", { action, id });
      await Promise.all([refresh(), data.refresh()]);
      if (action === "claim") feedback(r.message || "领取成功");
    });
  }
  return (
    <Page
      title={titles[route]}
      scroll={false}
      right={
        route === "messages" ? (
          <LinkButton onPress={() => act("readAll")}>全部已读</LinkButton>
        ) : route === "invites" ? (
          <LinkButton onPress={() => act("invite")}>生成邀请码</LinkButton>
        ) : undefined
      }
    >
      <FlatList
        data={data.items}
        refreshing={data.busy}
        onRefresh={data.refresh}
        contentContainerStyle={ui.body}
        onEndReached={data.loadMore}
        onEndReachedThreshold={0.6}
        ListFooterComponent={<Footer data={data} />}
        renderItem={({ item: i }) => (
          <Panel style={ui.box}>
            <Text selectable style={ui.label}>
              {i.plan
                ? plans[i.plan] || i.plan
                : i.name || i.title || i.reason || i.code || "系统消息"}
              {i.amount != null ? "   ¥" + i.amount : ""}
              {i.points != null
                ? "   " + (i.points > 0 ? "+" : "") + i.points + " 积分"
                : ""}
            </Text>
            {!!(i.content || i.orderNo) && (
              <Text selectable style={ui.muted}>
                {i.content || i.orderNo}
              </Text>
            )}
            {i.status && (
              <Text style={ui.muted}>
                {i.orderNo && i.status === "PENDING"
                  ? "待支付"
                  : states[i.status] || i.status}
              </Text>
            )}
            {i.createdAt && (
              <Text style={ui.muted}>
                {new Date(i.createdAt).toLocaleString()}
              </Text>
            )}
            {i.isRead === false && (
              <LinkButton onPress={() => act("read", i.id)}>
                标为已读
              </LinkButton>
            )}
            {route === "activities" && (
              <LinkButton onPress={() => act("claim", i.id)}>领取</LinkButton>
            )}
            {i.code &&
              (i.usedAt ? (
                <Text style={ui.muted}>已使用</Text>
              ) : (
                <Text
                  style={ui.link}
                  onPress={() =>
                    feedback("撤销这个邀请码？", "", [
                      { text: "取消" },
                      { text: "撤销", onPress: () => act("revoke", i.id) },
                    ])
                  }
                >
                  撤销邀请码
                </Text>
              ))}
          </Panel>
        )}
      />
    </Page>
  );
}
