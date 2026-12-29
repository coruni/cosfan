import { Theme } from "../theme";
import { Session } from "../session";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
export default function Layout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <StatusBar style="light" />
      <Theme>
        <Session>
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: "#151216" },
            }}
          />
        </Session>
      </Theme>
    </GestureHandlerRootView>
  );
}
