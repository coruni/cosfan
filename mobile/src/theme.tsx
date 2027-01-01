import Storage from "@react-native-async-storage/async-storage";
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  type ReactNode,
} from "react";
import { Keyboard, useColorScheme } from "react-native";
import {
  Button,
  Dialog,
  MD3DarkTheme,
  MD3LightTheme,
  PaperProvider,
  Portal,
  Snackbar,
  Text,
} from "react-native-paper";
import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import palettes from "./colors.json";

const themeKey = "foode-appearance";
export const modes = ["跟随系统", "浅色", "深色"];
const AppearanceContext = createContext({
  mode: modes[0],
  dark: false,
  change: async (_value: string) => {},
});
export const useAppearance = () => useContext(AppearanceContext);
export function useColors() {
  return useAppearance().dark ? palettes.dark : palettes.light;
}

function makeTheme(base: typeof MD3DarkTheme, c: typeof palettes.light) {
  return {
    ...base,
    roundness: 6,
    colors: {
      ...base.colors,
      primary: c.primary,
      onPrimary: c.primaryForeground,
      secondary: c.primary,
      onSecondary: c.primaryForeground,
      primaryContainer: c.accent,
      secondaryContainer: c.secondary,
      onPrimaryContainer: c.accentForeground,
      onSecondaryContainer: c.secondaryForeground,
      background: c.background,
      onBackground: c.foreground,
      surface: c.card,
      surfaceVariant: c.muted,
      onSurface: c.cardForeground,
      onSurfaceVariant: c.mutedForeground,
      outline: c.mutedForeground,
      outlineVariant: c.hairline,
      error: c.destructive,
      inverseSurface: c.foreground,
      inverseOnSurface: c.background,
      inversePrimary: c.background,
      elevation: {
        level0: "transparent",
        level1: c.card,
        level2: c.card,
        level3: c.popover,
        level4: c.muted,
        level5: c.muted,
      },
    },
  };
}
const light = makeTheme(MD3LightTheme, palettes.light);
const dark = makeTheme(MD3DarkTheme, palettes.dark);
type Choice = { text: string; onPress?: () => void };
type Prompt = { title: string; body?: string; choices: Choice[] };
type Feedback = (title: string, body?: string, choices?: Choice[]) => void;
const FeedbackContext = createContext<Feedback>(() => {});
export const useFeedback = () => useContext(FeedbackContext);
export function Theme({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState(modes[0]);
  const system = useColorScheme();
  const isDark = mode === "深色" || (mode === "跟随系统" && system === "dark");
  useEffect(() => {
    void Storage.getItem(themeKey)
      .then((saved) => {
        if (saved && modes.includes(saved)) setMode(saved);
      })
      .catch(() => {});
  }, []);
  const change = useCallback(async (value: string) => {
    await Storage.setItem(themeKey, value);
    setMode(value);
  }, []);
  const [prompt, ask] = useState<Prompt>();
  const [message, notify] = useState("");
  const { bottom } = useSafeAreaInsets();
  const show = useCallback<Feedback>((title, body, choices) => {
    Keyboard.dismiss();
    if (choices) {
      notify("");
      ask({ title, body, choices });
    } else notify(body ? title + " · " + body : title);
  }, []);
  return (
    <AppearanceContext.Provider value={{ mode, dark: isDark, change }}>
      <PaperProvider
        theme={isDark ? dark : light}
        settings={{
          icon: (props) => (
            <MaterialCommunityIcons
              {...props}
              name={
                props.name as React.ComponentProps<
                  typeof MaterialCommunityIcons
                >["name"]
              }
            />
          ),
        }}
      >
        <FeedbackContext.Provider value={show}>
          {children}
        </FeedbackContext.Provider>
        <Portal>
          <Dialog
            style={{ borderRadius: 32, overflow: "hidden" }}
            visible={!!prompt}
            onDismiss={() => ask(undefined)}
          >
            <Dialog.Title>{prompt?.title}</Dialog.Title>
            {!!prompt?.body && (
              <Dialog.Content>
                <Text variant="bodyMedium">{prompt.body}</Text>
              </Dialog.Content>
            )}
            <Dialog.Actions>
              {prompt?.choices.map((choice) => (
                <Button
                  key={choice.text}
                  onPress={() => {
                    ask(undefined);
                    choice.onPress?.();
                  }}
                >
                  {choice.text}
                </Button>
              ))}
            </Dialog.Actions>
          </Dialog>
          <Snackbar
            style={{ borderRadius: 26, overflow: "hidden" }}
            visible={!!message}
            duration={3300}
            onDismiss={() => notify("")}
            wrapperStyle={{ bottom: bottom + 78 }}
            action={{ label: "知道了", onPress: () => notify("") }}
          >
            {message}
          </Snackbar>
        </Portal>
      </PaperProvider>
    </AppearanceContext.Provider>
  );
}
