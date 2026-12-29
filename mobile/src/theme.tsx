import {
  createContext,
  useContext,
  useState,
  useCallback,
  type ReactNode,
} from "react";
import { Keyboard } from "react-native";
import {
  Button,
  Dialog,
  MD3DarkTheme,
  PaperProvider,
  Portal,
  Snackbar,
  Text,
} from "react-native-paper";
import MaterialCommunityIcons from "@expo/vector-icons/MaterialCommunityIcons";
import { useSafeAreaInsets } from "react-native-safe-area-context";

export const theme = {
  ...MD3DarkTheme,
  roundness: 6,
  colors: {
    ...MD3DarkTheme.colors,
    primary: "#ffb0c8",
    onPrimary: "#561a33",
    primaryContainer: "#71314a",
    onPrimaryContainer: "#ffd9e3",
    secondary: "#e3bdc9",
    onSecondary: "#412a33",
    secondaryContainer: "#553641",
    onSecondaryContainer: "#ffd9e3",
    background: "#151216",
    surface: "#151216",
    surfaceVariant: "#30292f",
    onSurface: "#f6edf2",
    onSurfaceVariant: "#d0c2c8",
    outline: "#a28d95",
    outlineVariant: "#52434b",
    inverseSurface: "#f1e4e9",
    inverseOnSurface: "#362e33",
    inversePrimary: "#893853",
    elevation: {
      ...MD3DarkTheme.colors.elevation,
      level1: "#241f24",
      level2: "#30292f",
      level3: "#382e35",
      level4: "#403139",
      level5: "#44353e",
    },
  },
};
type Choice = { text: string; onPress?: () => void };
type Prompt = { title: string; body?: string; choices: Choice[] };
type Feedback = (title: string, body?: string, choices?: Choice[]) => void;
const FeedbackContext = createContext<Feedback>(() => {});
export const useFeedback = () => useContext(FeedbackContext);
export function Theme({ children }: { children: ReactNode }) {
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
    <PaperProvider
      theme={theme}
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
  );
}
