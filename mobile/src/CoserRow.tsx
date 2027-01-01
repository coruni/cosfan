import { router } from "expo-router";
import { View } from "react-native";
import { Button, Row, useAction, useUi } from "./ui";
import { request } from "./api";
import { useSession } from "./session";

export type Coser = {
  id: string;
  title: string;
  following: boolean;
  count?: number;
};

export function CoserRow({
  item,
  onChange,
}: {
  item: Coser;
  onChange: () => void;
}) {
  const ui = useUi();
  const { account } = useSession();
  const { run, busy, feedback } = useAction();
  const following = item.following;
  function toggle() {
    if (!account?.user) return router.push("/auth");
    const change = () =>
      run(async () => {
        await request("community", {
          action: following ? "unfollow" : "follow",
          id: item.id,
        });

        feedback(following ? "已取消关注" : "已关注 " + item.title);
        onChange();
      });
    if (following)
      feedback("取消关注？", item.title, [
        { text: "保留" },
        { text: "取消关注", onPress: change },
      ]);
    else void change();
  }
  return (
    <View style={ui.row}>
      <View style={{ flex: 1 }}>
        <Row
          title={item.title}
          note={item.count === undefined ? undefined : item.count + " 套"}
          onPress={() =>
            router.push({
              pathname: "/category",
              params: { scope: "cosers", refId: item.id, title: item.title },
            })
          }
        />
      </View>
      <Button
        busy={busy}
        soft={following}
        text={following ? "已关注" : "关注"}
        onPress={toggle}
      />
    </View>
  );
}
