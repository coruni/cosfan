import { Tabs } from "expo-router";
import { type ComponentProps } from "react";
import { Pressable, View } from "react-native";
import { BottomNavigation } from "react-native-paper";
import { useSession } from "../../session";
const tabs = {
  index: ["首页", "home", "home-outline"],
  discover: ["发现", "compass", "compass-outline"],
  library: ["收藏", "bookmark-multiple", "bookmark-multiple-outline"],
  me: ["我的", "account", "account-outline"],
} as const;
type BarProps = Parameters<
  NonNullable<ComponentProps<typeof Tabs>["tabBar"]>
>[0];
function NavigationBar({ state, emitter, navigateToTab, insets }: BarProps) {
  const { account } = useSession();
  const routes = state.routes.map((r) => {
    const [title, focusedIcon, unfocusedIcon] =
      tabs[r.name as keyof typeof tabs];
    return {
      key: r.key,
      title,
      focusedIcon,
      unfocusedIcon,
      badge: r.name === "me" ? account?.user?.unread || undefined : undefined,
    };
  });
  return (
    <BottomNavigation.Bar
      navigationState={{ index: state.index, routes }}
      safeAreaInsets={insets}
      shifting={false}
      renderTouchable={(tab) => (
        <Pressable
          key={tab.key}
          style={{ flex: 1 }}
          onPress={tab.onPress}
          onLongPress={tab.onLongPress}
          testID={tab.testID}
          accessibilityLabel={tab.accessibilityLabel}
          accessibilityRole={tab.accessibilityRole}
          accessibilityState={tab.accessibilityState}
        >
          <View pointerEvents="none" style={{ marginVertical: -8 }}>
            {tab.children}
          </View>
        </Pressable>
      )}
      style={{
        backgroundColor: "#241f24",
        borderTopLeftRadius: 28,
        borderTopRightRadius: 28,
        overflow: "hidden",
      }}
      activeColor="#ffd9e3"
      inactiveColor="#d2c2c7"
      activeIndicatorStyle={{ backgroundColor: "#613848", borderRadius: 24 }}
      onTabPress={({ route, preventDefault }) => {
        const event = emitter.emit({
          type: "tabPress",
          target: route.key,
          canPreventDefault: true,
        });
        if (event.defaultPrevented) preventDefault();
        else if (route.key !== state.routes[state.index].key)
          navigateToTab(route.key);
      }}
      onTabLongPress={({ route }) =>
        emitter.emit({ type: "tabLongPress", target: route.key })
      }
    />
  );
}
export default function TabLayout() {
  return (
    <Tabs
      tabBar={(props) => <NavigationBar {...props} />}
      screenOptions={{
        headerShown: false,
        sceneStyle: { backgroundColor: "#151216" },
      }}
    >
      {Object.entries(tabs).map(([name, [title]]) => (
        <Tabs.Screen key={name} name={name} options={{ title }} />
      ))}
    </Tabs>
  );
}
