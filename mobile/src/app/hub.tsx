import { router, useFocusEffect } from "expo-router";
import { useCallback, useState, useRef } from "react";
import { View, Text, FlatList, ScrollView } from "react-native";
import { ProgressBar } from "react-native-paper";
import { request } from "../api";
import { useSession } from "../session";
import {
  Button,
  Page,
  Panel,
  Row,
  Segments,
  State,
  Footer,
  useAction,
  useList,
  useUi,
} from "../ui";
import { CoserRow, type Coser } from "../CoserRow";

type Tasks = {
  level: number;
  signed: boolean;
  streak: number;
  points: number;
  count: number;
  complete: boolean;
  profileClaimed: boolean;
  readClaimed: boolean;
  passClaimed: boolean;
  cost: number;
  frame: string;
};
function TaskPanel() {
  const ui = useUi();
  const { account, refresh } = useSession();
  const { run, busy, feedback } = useAction();
  const [task, setTask] = useState<Tasks>();
  const [error, setError] = useState("");
  const controller = useRef<AbortController | null>(null);
  const retry = useCallback(async () => {
    controller.current?.abort();
    const ctrl = new AbortController();
    controller.current = ctrl;
    setError("");
    try {
      const result = await request<Tasks>("tasks", undefined, ctrl.signal);
      if (!ctrl.signal.aborted) setTask(result);
    } catch (e) {
      if (!ctrl.signal.aborted) setError((e as Error).message);
    }
  }, []);
  useFocusEffect(
    useCallback(() => {
      void retry();
      return () => controller.current?.abort();
    }, [retry]),
  );
  if (error || !task) return <State error={error} retry={retry} />;
  const t = task;
  function act(action: string, extra: object = {}) {
    void run(async () => {
      try {
        const result = await request("community", { action, ...extra });
        feedback(result.message || "操作成功");
        void refresh();
      } finally {
        await retry();
      }
    });
  }
  const permanent = account?.user?.isMember && !account.user.membershipEndDate;
  return (
    <ScrollView contentContainerStyle={ui.body}>
      <Panel style={ui.box}>
        <Text style={ui.title}>{t.points} 积分</Text>
        <Text style={ui.muted}>
          Lv.{t.level} · 连续签到 {t.streak} 天
        </Text>
        {t.signed ? (
          <Text style={ui.label}>今日已签到</Text>
        ) : (
          <Button
            busy={busy}
            text={"每日签到 +" + ((t.streak + 1) % 7 === 0 ? 25 : 5)}
            onPress={() => act("checkIn")}
          />
        )}
      </Panel>
      <Panel style={ui.box}>
        <Text style={ui.label}>今日阅读 · {t.count} / 5 套</Text>
        <ProgressBar
          progress={Math.min(1, t.count / 5)}
          style={{ height: 6, borderRadius: 3 }}
        />
        {t.readClaimed ? (
          <Text style={ui.muted}>已领取 3 积分</Text>
        ) : t.count >= 5 ? (
          <Button
            busy={busy}
            text="领取 3 积分"
            onPress={() => act("readReward")}
          />
        ) : (
          <Row title="浏览图集" onPress={() => router.navigate("/")} />
        )}
        {t.profileClaimed ? (
          <Text style={ui.muted}>已领取资料奖励</Text>
        ) : t.complete ? (
          <Button
            busy={busy}
            text="领取资料奖励 +10"
            onPress={() => act("profileReward")}
          />
        ) : (
          <Row
            title="完善昵称和简介"
            note="+10 积分"
            onPress={() => router.push("/account")}
          />
        )}
      </Panel>
      {t.cost > 0 && !permanent && (
        <Panel style={ui.box}>
          <Text style={ui.label}>一天会员 · {t.cost} 积分</Text>
          {t.passClaimed ? (
            <Text style={ui.muted}>今日已兑换</Text>
          ) : t.points < t.cost ? (
            <Text style={ui.muted}>还差 {t.cost - t.points} 积分</Text>
          ) : (
            <Button
              text="兑换会员"
              busy={busy}
              onPress={() =>
                feedback("兑换一天会员？", "将扣除 " + t.cost + " 积分", [
                  { text: "取消" },
                  {
                    text: "确认兑换",
                    onPress: () => act("dayPass", { cost: t.cost }),
                  },
                ])
              }
            />
          )}
        </Panel>
      )}
      {t.level > 1 && (
        <Panel style={ui.box}>
          <Text style={ui.label}>头像框</Text>
          {["", "rose", "gold"].slice(0, t.level).map((value, i) => (
            <Button
              key={value}
              text={
                (value === t.frame ? "✓ " : "") + ["默认", "玫瑰", "金色"][i]
              }
              soft={value !== t.frame}
              busy={busy}
              onPress={() => act("frame", { value })}
            />
          ))}
        </Panel>
      )}
      <Row
        title="积分明细"
        onPress={() => router.push("/records?kind=points")}
      />
    </ScrollView>
  );
}
function Follows() {
  const ui = useUi();
  const list = useList<Coser>("follows");
  return (
    <FlatList
      data={list.items}
      contentContainerStyle={ui.body}
      keyExtractor={(item) => item.id}
      ListHeaderComponent={
        <Button
          text="发现更多 Coser"
          soft
          onPress={() => router.navigate("/discover")}
        />
      }
      renderItem={({ item }) => (
        <CoserRow item={item} onChange={list.refresh} />
      )}
      onEndReached={list.loadMore}
      ListFooterComponent={<Footer data={list} />}
    />
  );
}
const feeds: Record<string, string> = {
  关注更新: "following",
  推荐: "you",
  收藏夹: "folders",
  已隐藏: "hidden",
  日榜: "day",
  周榜: "week",
  月榜: "month",
  随机: "random",
};
function Feed() {
  const ui = useUi();
  const [filter, setFilter] = useState("关注更新");
  const list = useList<{
    id: string;
    title: string;
    folder?: string;
    seen: boolean;
  }>("feed?mode=" + feeds[filter]);
  const { run, busy } = useAction();
  return (
    <View style={{ flex: 1 }}>
      <View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ padding: 10, gap: 8 }}
        >
          {Object.keys(feeds).map((key) => (
            <Button
              key={key}
              text={key}
              soft={filter !== key}
              onPress={() => (filter === key ? list.refresh() : setFilter(key))}
            />
          ))}
        </ScrollView>
      </View>
      <FlatList
        data={list.items}
        contentContainerStyle={ui.body}
        keyExtractor={(item) => item.id}
        onEndReached={list.loadMore}
        ListFooterComponent={<Footer data={list} />}
        renderItem={({ item }) => (
          <Panel style={ui.box}>
            <Row
              title={item.title}
              note={item.seen ? "已读" : undefined}
              onPress={() =>
                router.push({ pathname: "/album", params: { id: item.id } })
              }
            />
            {filter === "收藏夹" && (
              <Text style={ui.muted}>{item.folder || "默认收藏夹"}</Text>
            )}
            {filter === "已隐藏" && (
              <Button
                soft
                busy={busy}
                text="恢复显示"
                onPress={() =>
                  run(async () => {
                    await request("community", {
                      action: "restore",
                      id: item.id,
                    });
                    await list.refresh();
                  })
                }
              />
            )}
          </Panel>
        )}
      />
    </View>
  );
}
export default function Hub() {
  const [tab, select] = useState("任务");
  const { account, error, refresh } = useSession();
  return (
    <Page title="任务与关注" scroll={false}>
      {!account ? (
        <State error={error} retry={refresh} />
      ) : !account.user ? (
        <Button text="登录后使用" onPress={() => router.push("/auth")} />
      ) : (
        <>
          <View style={{ paddingHorizontal: 14, paddingVertical: 8 }}>
            <Segments
              labels={["任务", "我的关注", "动态"]}
              active={tab}
              onSelect={select}
            />
          </View>
          {tab === "任务" ? (
            <TaskPanel />
          ) : tab === "我的关注" ? (
            <Follows />
          ) : (
            <Feed />
          )}
        </>
      )}
    </Page>
  );
}
