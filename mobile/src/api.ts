import Constants from "expo-constants";
import { Platform } from "react-native";

const host =
  Constants.expoConfig?.hostUri?.split(":")[0] ||
  (Platform.OS === "android" ? "10.0.2.2" : "localhost");
const base = (
  process.env.EXPO_PUBLIC_API_URL || "http://" + host + ":4321"
).replace(/\/$/, "");
export const url = (path: string) => new URL(path, base).href;
export type Card = {
  id: string;
  title: string;
  name?: string;
  cover: string;
  count: number;
};
export type Photo = { src: string; preview: string; thumb: string };
export async function load<T>(query: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(base + "/api/mobile/gallery?" + query, {
    signal,
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
