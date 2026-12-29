import {
  LinkButton,
  RippleClip,
  Panel,
  Page,
  Button,
  Row,
  State,
  ui,
  useAction,
  pink,
} from "../ui";

import { Card, RadioButton } from "react-native-paper";
import { Site } from "../Site";
import { useEffect, useState } from "react";
import { Text, View, Linking, AppState } from "react-native";
import { router } from "expo-router";
import { Image } from "expo-image";
import { useSession } from "../session";
import { request, type Method } from "../api";
export const plans: Record<string, string> = {
  "1m": "月卡",
  "3m": "季卡",
  "6m": "半年卡",
  "12m": "年卡",
  lifetime: "永久会员",
};
type Payment = {
  orderNo: string;
  qr?: string;
  action?: { kind: string; url: string };
  paymentUrl?: string;
};
export default function Vip() {
  const { legacy } = useSession();
  return legacy ? (
    <Page title="会员中心" scroll={false}>
      <Site path="/vip" />
    </Page>
  ) : (
    <NativeScreen />
  );
}
function NativeScreen() {
  const { account, refresh, error } = useSession(),
    user = account?.user;
  const [selected, select] = useState(""),
    [payment, setPayment] = useState<Payment>();
  const [notice, setNotice] = useState("");
  const { run, busy, feedback } = useAction();
  const plan =
    account?.plans.find((p) => p.plan === selected) || account?.plans[0];
  const no = payment?.orderNo;
  useEffect(() => {
    if (!no) return;
    let live = true,
      pending = false,
      tries = 0;
    async function check() {
      if (!live || pending || AppState.currentState !== "active") return;
      pending = true;
      try {
        const r = await request<{ paid: boolean; status: string }>(
          "status?orderNo=" + encodeURIComponent(no!),
        );
        if (live && r.paid) {
          live = false;
          setPayment(undefined);
          setNotice("支付成功");
          await refresh();
        } else if (live)
          setNotice(
            r.status === "PENDING" ? "等待支付确认" : "订单状态 " + r.status,
          );
      } catch {
        if (live) setNotice("暂时无法确认，请到订单页核实");
      } finally {
        pending = false;
      }
    }
    const timer = setInterval(() => {
      if (++tries <= 60) void check();
    }, 5000);
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") void check();
    });
    return () => {
      live = false;
      clearInterval(timer);
      sub.remove();
    };
  }, [no, refresh]);
  function pay(m: Method) {
    if (!user) {
      router.push("/auth");
      return;
    }
    if (!plan) return;
    feedback("确认开通 " + plans[plan.plan], m.label + " · ¥" + plan.price, [
      { text: "取消" },
      {
        text: "创建订单",
        onPress: () =>
          run(async () => {
            const p = await request<Payment>("order", {
              ...plan,
              paymentMethod: m.paymentMethod,
              type: m.type,
            });
            setPayment(p);
            setNotice("请完成支付，返回后自动核实订单");
            const target = p.action?.url || p.paymentUrl;
            if (!p.qr && target && /^https:\/\//i.test(target))
              await Linking.openURL(target);
            else if (!p.qr) throw Error("无法打开支付地址，请在订单页核实");
          }),
      },
    ]);
  }
  return (
    <Page
      title="会员中心"
      right={<LinkButton onPress={refresh}>刷新</LinkButton>}
    >
      <Panel
        style={[ui.box, { backgroundColor: "#362b25", paddingVertical: 24 }]}
      >
        <Text style={[ui.title, { color: "#ffda99" }]}>Foode VIP</Text>
        <Text style={ui.label}>
          {user?.isMember
            ? user.membershipEndDate
              ? "有效期至 " + user.membershipEndDate.slice(0, 10)
              : "永久会员"
            : "解锁会员图集"}
        </Text>
        <Text style={ui.muted}>
          会员权益以账户实际状态为准。付款后请返回此页确认。
        </Text>
      </Panel>
      {!account ? (
        <State error={error} retry={refresh} />
      ) : (
        <>
          {notice && <Text style={ui.link}>{notice}</Text>}
          {payment ? (
            <Panel style={ui.box}>
              <Text selectable style={ui.muted}>
                订单号 {no}
              </Text>
              {payment.qr && (
                <Image
                  source={payment.qr}
                  style={{ width: 240, height: 240, alignSelf: "center" }}
                />
              )}
              <Button
                text="查询支付结果"
                onPress={() =>
                  run(async () => {
                    const r = await request<{ paid: boolean }>(
                      "status?orderNo=" + encodeURIComponent(payment.orderNo),
                    );
                    if (r.paid) {
                      setPayment(undefined);
                      await refresh();
                    }
                    setNotice(r.paid ? "支付成功" : "尚未确认付款");
                  })
                }
              />
              <Button
                soft
                text="返回套餐列表"
                onPress={() => {
                  setPayment(undefined);
                  setNotice("");
                }}
              />
            </Panel>
          ) : (
            <>
              {account.plans.map((p) => (
                <RippleClip key={p.plan} radius={30}>
                  <Card
                    mode="contained"
                    style={{
                      borderRadius: 30,
                      overflow: "hidden",
                      backgroundColor: plan === p ? "#51303e" : "#241f24",
                    }}
                    onPress={() => select(p.plan)}
                  >
                    <View
                      style={[
                        ui.row,
                        { paddingHorizontal: 14, paddingVertical: 12 },
                      ]}
                    >
                      <RadioButton.Android
                        value={p.plan}
                        status={plan === p ? "checked" : "unchecked"}
                        onPress={() => select(p.plan)}
                      />
                      <Text style={[ui.label, { flex: 1 }]}>
                        {plans[p.plan]}
                      </Text>
                      <Text
                        style={[
                          ui.title,
                          {
                            color: plan === p ? pink : "white",
                            marginRight: 6,
                          },
                        ]}
                      >
                        ¥{p.price}
                      </Text>
                    </View>
                  </Card>
                </RippleClip>
              ))}
              {!user ? (
                <Button
                  text="登录后开通"
                  onPress={() => router.push("/auth")}
                />
              ) : plan && account.methods.length ? (
                account.methods.map((m) => (
                  <Button
                    key={m.label}
                    busy={busy}
                    text={m.label + " · 支付 ¥" + plan.price}
                    onPress={() => pay(m)}
                  />
                ))
              ) : (
                <State empty="暂未开放购买" />
              )}
            </>
          )}
          {user && (
            <Row
              title="我的订单"
              onPress={() => router.push("/records?kind=orders")}
            />
          )}
        </>
      )}
    </Page>
  );
}
