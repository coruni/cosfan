import { Theme, useColors, useAppearance } from "../theme";
import { Session } from "../session";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
export default function Layout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <Theme>
        <Screens />
      </Theme>
    </GestureHandlerRootView>
  );
}
function Screens() {
  const colors = useColors();
  const { dark } = useAppearance();
  return (
    <Session>
      <StatusBar style={dark ? "light" : "dark"} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
        }}
      />
    </Session>
  );
}
