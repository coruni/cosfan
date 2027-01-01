import { useRef, useState, useCallback } from "react";
import { ActivityIndicator, BackHandler, Linking, View } from "react-native";
import { WebView } from "react-native-webview";
import { useFocusEffect } from "expo-router";
import { url, base } from "./api";
import { State, useUi } from "./ui";
import { useFeedback, useColors } from "./theme";

export function Site({ path }: { path: string }) {
  const ui = useUi();
  const colors = useColors();
  const ref = useRef<WebView<unknown>>(null);
  const canBack = useRef(false);
  const [failed, setFailed] = useState(false);
  const feedback = useFeedback();
  const source = url(path);
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        if (!canBack.current || !ref.current) return false;
        ref.current.goBack();
        return true;
      });
      return () => sub.remove();
    }, []),
  );
  if (!source.startsWith(base + "/")) return <State empty="页面不可用" />;
  if (failed)
    return (
      <State error="网页加载失败，请检查网络" retry={() => setFailed(false)} />
    );
  function open(dest: string) {
    if (/^https:\/\//i.test(dest))
      void Linking.openURL(dest).catch(() => feedback("无法打开这个链接"));
  }
  return (
    <View style={ui.screen}>
      <WebView<unknown>
        ref={ref}
        source={{ uri: source }}
        style={{ backgroundColor: colors.background }}
        sharedCookiesEnabled
        thirdPartyCookiesEnabled={false}
        onNavigationStateChange={(s) => {
          canBack.current = s.canGoBack;
        }}
        startInLoadingState
        renderLoading={() => (
          <ActivityIndicator
            color={colors.primary}
            style={{ position: "absolute", alignSelf: "center", top: 40 }}
          />
        )}
        onError={() => setFailed(true)}
        onOpenWindow={({ nativeEvent }) => open(nativeEvent.targetUrl)}
        onShouldStartLoadWithRequest={({ url: dest }) => {
          if (dest.startsWith(base + "/") || dest === "about:blank")
            return true;
          open(dest);
          return false;
        }}
      />
    </View>
  );
}
