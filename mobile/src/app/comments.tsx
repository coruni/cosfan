import {
  LinkButton,
  Panel,
  Page,
  Button,
  Field,
  Footer,
  useUi,
  useList,
  useAction,
} from "../ui";

import { useState } from "react";
import { View, Text, FlatList } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { request } from "../api";
import { useSession } from "../session";
type Comment = {
  id: number;
  content: string;
  author?: { nickname?: string; username?: string };
  replies?: Comment[];
};
const who = (c: Comment) => c.author?.nickname || c.author?.username || "用户";
export default function Comments() {
  const ui = useUi();
  const { id } = useLocalSearchParams<{ id: string }>();
  const data = useList<Comment>("comments?id=" + encodeURIComponent(id));
  const [content, edit] = useState(""),
    [parent, reply] = useState<Comment>();
  const { account } = useSession(),
    { run, busy, feedback } = useAction();
  function render(c: Comment) {
    return (
      <View key={c.id} style={{ gap: 6 }}>
        <Text style={ui.muted}>{who(c)}</Text>
        <Text selectable style={ui.label}>
          {c.content}
        </Text>
        <View style={ui.row}>
          <LinkButton onPress={() => reply(c)}>回复</LinkButton>
          <Text
            style={ui.muted}
            onPress={() => router.push("/report?target=comment&id=" + c.id)}
          >
            举报
          </Text>
        </View>
      </View>
    );
  }
  return (
    <Page title="评论" scroll={false}>
      <FlatList
        data={data.items}
        keyExtractor={(i) => String(i.id)}
        contentContainerStyle={ui.body}
        onEndReached={data.loadMore}
        onEndReachedThreshold={0.6}
        ListFooterComponent={<Footer data={data} />}
        renderItem={({ item }) => (
          <Panel style={ui.box}>
            {render(item)}
            <View style={{ paddingLeft: 14, gap: 12 }}>
              {item.replies?.map(render)}
            </View>
          </Panel>
        )}
      />
      <Panel style={ui.box}>
        {parent && (
          <LinkButton onPress={() => reply(undefined)}>
            回复 {who(parent)} · 取消
          </LinkButton>
        )}
        {account?.user ? (
          <View style={ui.row}>
            <Field
              style={{ flex: 1 }}
              placeholder="写下评论"
              value={content}
              onChangeText={edit}
              maxLength={1000}
            />
            <Button
              text="发送"
              busy={busy}
              onPress={() =>
                run(async () => {
                  const r = await request("comment", {
                    articleId: id,
                    content,
                    parentId: parent?.id,
                  });
                  edit("");
                  reply(undefined);
                  await data.refresh();
                  feedback(r.message || "已提交");
                })
              }
            />
          </View>
        ) : (
          <Button text="登录后评论" onPress={() => router.push("/auth")} />
        )}
      </Panel>
    </Page>
  );
}
