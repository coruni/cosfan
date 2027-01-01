import { CoserRow, type Coser } from "../../CoserRow";
import { useState } from "react";
import { Text, FlatList, View } from "react-native";
import { router } from "expo-router";
import { Page, Field, Segments, Row, useList, Footer, useUi } from "../../ui";
const scopes: Record<string, string> = {
  Coser: "cosers",
  作品: "works",
  角色: "characters",
};
export default function Discover() {
  const ui = useUi();
  const [tab, select] = useState("Coser"),
    [text, edit] = useState(""),
    [q, search] = useState("");
  const scope = scopes[tab];
  const data = useList<Coser>(scope + "?q=" + encodeURIComponent(q));
  return (
    <Page title="发现" back={false} scroll={false}>
      <View style={ui.body}>
        <Segments
          labels={Object.keys(scopes)}
          active={tab}
          onSelect={(t) => {
            select(t);
            edit("");
            search("");
          }}
        />
        <Field
          style={{ height: 38, fontSize: 14 }}
          value={text}
          placeholder={"搜索" + tab}
          onChangeText={edit}
          onSubmitEditing={() => search(text.trim())}
          returnKeyType="search"
        />
        {q ? (
          <Text
            style={ui.link}
            onPress={() => {
              edit("");
              search("");
            }}
          >
            清除筛选
          </Text>
        ) : null}
      </View>
      <FlatList
        style={{ paddingHorizontal: 18 }}
        data={data.items}
        keyExtractor={(i) => i.id}
        onEndReached={data.loadMore}
        onEndReachedThreshold={0.6}
        ListFooterComponent={<Footer data={data} />}
        renderItem={({ item }) =>
          scope === "cosers" ? (
            <CoserRow
              item={item}
              onChange={() =>
                data.update(item, { ...item, following: !item.following })
              }
            />
          ) : (
            <Row
              title={item.title}
              note={item.count + " 套"}
              onPress={() =>
                router.push({
                  pathname: "/category",
                  params: { scope, refId: item.id, title: item.title },
                })
              }
            />
          )
        }
      />
    </Page>
  );
}
