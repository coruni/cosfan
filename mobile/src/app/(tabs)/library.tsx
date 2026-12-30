import { Card as PaperCard } from "react-native-paper";
import { Site } from "../../Site";
import { useState } from "react";
import { Text, FlatList, View } from "react-native";
import { router } from "expo-router";
import { Image } from "expo-image";
import { Page, Segments, useList, Footer, Button, ui } from "../../ui";
import { url, type Card } from "../../api";
import { useSession } from "../../session";
import Gallery from "../../Gallery";
const sections: Record<string, string> = {
  收藏: "favorites",
  点赞: "likes",
  历史: "history",
  本机: "local",
};
function Remote({ path }: { path: string }) {
  const data = useList<Card>(path);
  return (
    <FlatList
      data={data.items}
      contentContainerStyle={ui.body}
      keyExtractor={(i) => i.id}
      onEndReached={data.loadMore}
      onEndReachedThreshold={0.6}
      ListFooterComponent={<Footer data={data} />}
      renderItem={({ item }) => (
        <PaperCard
          mode="contained"
          style={{ borderRadius: 26, overflow: "hidden" }}
          contentStyle={[ui.row, { padding: 10 }]}
          onPress={() =>
            router.push({ pathname: "/album", params: { id: item.id } })
          }
        >
          <Image
            source={url(item.cover)}
            recyclingKey={item.id + ":" + item.cover}
            style={{ width: 76, height: 92, borderRadius: 21 }}
          />
          <View style={{ flex: 1, gap: 8 }}>
            <Text style={ui.label} numberOfLines={2}>
              {item.title}
            </Text>
            <Text style={ui.muted}>{item.count} 张</Text>
          </View>
        </PaperCard>
      )}
    />
  );
}
export default function Library() {
  const { account, legacy } = useSession();
  const [tab, setTab] = useState(account?.user ? "收藏" : "本机");
  return (
    <Page title="我的收藏" back={false} scroll={false}>
      <View style={{ paddingHorizontal: 12, paddingVertical: 8 }}>
        <Segments
          labels={Object.keys(sections)}
          active={tab}
          onSelect={setTab}
        />
      </View>
      {tab === "本机" ? (
        <Gallery offline />
      ) : legacy ? (
        <Site key={tab} path={"/profile?tab=" + sections[tab]} />
      ) : account?.user ? (
        <Remote
          key={tab + account.user.id + String(account.prefs?.nsfwView)}
          path={sections[tab]}
        />
      ) : (
        <View style={ui.body}>
          <Button
            text="登录后查看账号记录"
            onPress={() => router.push("/auth")}
          />
        </View>
      )}
    </Page>
  );
}
