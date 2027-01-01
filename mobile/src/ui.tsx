import {
  Appbar,
  Button as PaperButton,
  TextInput,
  List,
  Surface,
  ActivityIndicator,
} from "react-native-paper";
import { useFeedback, useColors } from "./theme";
import { type ReactNode, useCallback, useState, useRef } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from "react-native";
import { router, useFocusEffect } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import Ionicons from "@expo/vector-icons/Ionicons";
import { request, RequestError } from "./api";
export const useUi = () => {
  const colors = useColors();
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    body: { padding: 14, gap: 10, paddingBottom: 24 },
    row: { flexDirection: "row", alignItems: "center", gap: 12 },
    title: { fontSize: 23, fontWeight: "800", color: colors.foreground },
    label: { fontSize: 16, fontWeight: "600", color: colors.foreground },
    muted: { color: colors.mutedForeground, fontSize: 14, lineHeight: 21 },
    box: {
      backgroundColor: colors.card,
      padding: 12,
      borderRadius: 24,
      gap: 8,
      overflow: "hidden",
    },
    link: {
      fontWeight: "600",
      color: colors.primary,
      fontSize: 15,
      paddingVertical: 6,
    },
  });
};
// Clip the native Android ripple on a separate, non-flattened parent.
export function RippleClip({
  children,
  radius = 28,
  flex,
}: {
  children: ReactNode;
  radius?: number;
  flex?: number;
}) {
  return (
    <View
      collapsable={false}
      style={{ borderRadius: radius, overflow: "hidden", flex }}
    >
      {children}
    </View>
  );
}
export function LinkButton({
  children,
  onPress,
}: {
  children: ReactNode;
  onPress: () => void;
}) {
  const colors = useColors();
  return (
    <RippleClip>
      <PaperButton compact onPress={onPress} textColor={colors.primary}>
        {children}
      </PaperButton>
    </RippleClip>
  );
}
export function Panel({
  children,
  style,
}: {
  children: ReactNode;
  style?: React.ComponentProps<typeof Surface>["style"];
}) {
  const ui = useUi();
  return (
    <Surface elevation={0} style={[ui.box, style]}>
      {children}
    </Surface>
  );
}
export function Header({
  title,
  back = true,
  right,
}: {
  title: string;
  back?: boolean;
  right?: ReactNode;
}) {
  return (
    <Appbar.Header
      statusBarHeight={0}
      style={{
        backgroundColor: "transparent",
        height: 50,
        paddingHorizontal: back ? 2 : 8,
      }}
    >
      {back && (
        <Appbar.BackAction
          accessibilityLabel="返回"
          onPress={() =>
            router.canGoBack() ? router.back() : router.replace("/")
          }
        />
      )}
      <Appbar.Content
        title={title}
        titleStyle={{
          fontSize: back ? 18 : 23,
          fontWeight: back ? "600" : "800",
        }}
      />
      {right}
    </Appbar.Header>
  );
}
export function Page({
  title,
  children,
  back = true,
  right,
  scroll = true,
}: {
  title: string;
  children: ReactNode;
  back?: boolean;
  right?: ReactNode;
  scroll?: boolean;
}) {
  const ui = useUi();
  return (
    <SafeAreaView
      edges={
        back ? ["top", "bottom", "left", "right"] : ["top", "left", "right"]
      }
      style={ui.screen}
    >
      <Header title={title} back={back} right={right} />
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        {scroll ? (
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={ui.body}
          >
            {children}
          </ScrollView>
        ) : (
          children
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
export function Button({
  text,
  onPress,
  busy = false,
  soft = false,
}: {
  text: string;
  onPress: () => void;
  busy?: boolean;
  soft?: boolean;
}) {
  return (
    <RippleClip radius={32}>
      <PaperButton
        mode={soft ? "contained-tonal" : "contained"}
        disabled={busy}
        loading={busy}
        onPress={onPress}
        style={{ borderRadius: 32, overflow: "hidden" }}
        contentStyle={{ minHeight: 40 }}
        labelStyle={{ fontSize: 14, marginVertical: 8, fontWeight: "600" }}
      >
        {text}
      </PaperButton>
    </RippleClip>
  );
}
export function Field({
  placeholder,
  style,
  ...props
}: React.ComponentProps<typeof TextInput>) {
  const colors = useColors();
  return (
    <TextInput
      dense
      mode="outlined"
      autoCapitalize="none"
      autoCorrect={false}
      label={placeholder}
      outlineStyle={{ borderRadius: 24 }}
      contentStyle={{ paddingHorizontal: 20 }}
      {...props}
      style={[{ backgroundColor: colors.card }, style]}
    />
  );
}
export function Row({
  title,
  note,
  onPress,
  icon,
}: {
  title: string;
  note?: string;
  onPress: () => void;
  icon?: React.ComponentProps<typeof Ionicons>["name"];
}) {
  const ui = useUi();
  const colors = useColors();
  return (
    <RippleClip radius={26}>
      <List.Item
        title={title}
        titleNumberOfLines={2}
        onPress={onPress}
        style={{
          minHeight: 48,
          paddingVertical: 4,
          justifyContent: "center",
          paddingRight: 0,
          borderRadius: 26,
          overflow: "hidden",
        }}
        left={
          icon
            ? () => <Ionicons name={icon} size={21} color={colors.primary} />
            : undefined
        }
        right={() => (
          <View style={ui.row}>
            {note && <Text style={ui.muted}>{note}</Text>}
            <Ionicons
              name="chevron-forward"
              size={18}
              color={colors.mutedForeground}
            />
          </View>
        )}
      />
    </RippleClip>
  );
}
export function Segments({
  labels,
  active,
  onSelect,
}: {
  labels: string[];
  active: string;
  onSelect: (v: string) => void;
}) {
  const ui = useUi();
  const colors = useColors();
  return (
    <View style={[ui.row, { gap: 6 }]}>
      {labels.map((t) => (
        <RippleClip key={t} flex={1}>
          <PaperButton
            mode={active === t ? "contained-tonal" : "text"}
            accessibilityRole="tab"
            accessibilityState={{ selected: active === t }}
            onPress={() => onSelect(t)}
            buttonColor={active === t ? colors.primary : colors.card}
            textColor={
              active === t ? colors.primaryForeground : colors.mutedForeground
            }
            style={{
              borderRadius: 28,
              overflow: "hidden",
              minWidth: 0,
              backgroundColor: active === t ? colors.primary : colors.card,
            }}
            contentStyle={{ minHeight: 36 }}
            labelStyle={{
              fontSize: 14,
              marginHorizontal: 2,
              marginVertical: 7,
              fontWeight: active === t ? "700" : "500",
            }}
          >
            {t}
          </PaperButton>
        </RippleClip>
      ))}
    </View>
  );
}
export function State({
  error,
  retry,
  empty,
}: {
  error?: string;
  retry?: () => void;
  empty?: string;
}) {
  const ui = useUi();
  const colors = useColors();
  return (
    <View style={{ padding: 24, gap: 12, alignItems: "center" }}>
      {error || empty ? (
        <Text style={ui.muted}>{error || empty}</Text>
      ) : (
        <ActivityIndicator color={colors.primary} />
      )}
      {error && retry && <Button text="重新加载" soft onPress={retry} />}
    </View>
  );
}
export function useAction() {
  const feedback = useFeedback();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      if (
        e instanceof RequestError &&
        e.status === 401 &&
        e.message === "请先登录"
      )
        router.push("/auth");
      else feedback("操作未完成", (e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { run, busy, feedback };
}
export function useList<T>(path: string) {
  const [items, setItems] = useState<T[]>([]),
    [more, setMore] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(true);
  const ctrl = useRef<AbortController | null>(null),
    page = useRef(0);
  const fetchPage = useCallback(
    async (n: number) => {
      ctrl.current?.abort();
      const c = new AbortController();
      ctrl.current = c;
      setBusy(true);
      setError("");
      if (n === 1) {
        setMore(false);
        setItems([]);
        page.current = 0;
      }
      try {
        const data = await request<{ items: T[]; more: boolean }>(
          path + (path.includes("?") ? "&" : "?") + "page=" + n,
          undefined,
          c.signal,
        );
        if (!c.signal.aborted) {
          page.current = n;
          setMore(data.more && data.items.length > 0);
          setItems((prev) => (n === 1 ? data.items : prev.concat(data.items)));
        }
      } catch (e) {
        if (!c.signal.aborted) setError((e as Error).message);
      } finally {
        if (!c.signal.aborted) {
          ctrl.current = null;
          setBusy(false);
        }
      }
    },
    [path],
  );
  useFocusEffect(
    useCallback(() => {
      void fetchPage(1);
      return () => ctrl.current?.abort();
    }, [fetchPage]),
  );
  return {
    items,
    busy,
    error,
    more,
    update: (item: T, next: T) =>
      setItems((prev) => prev.map((row) => (row === item ? next : row))),
    refresh: () => fetchPage(1),
    loadMore: () => {
      if (more && !busy && !error && !ctrl.current)
        void fetchPage(page.current + 1);
    },
    next: () => fetchPage(page.current + 1),
  };
}
export function Footer({
  data,
}: {
  data: Pick<ReturnType<typeof useList>, "busy" | "error" | "items" | "next">;
}) {
  return data.busy || data.error || !data.items.length ? (
    <State
      error={data.error}
      retry={data.next}
      empty={data.busy ? "" : "暂无记录"}
    />
  ) : null;
}
