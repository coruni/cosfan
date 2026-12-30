import Constants from "expo-constants";
import { Platform } from "react-native";
import * as Device from "expo-device";
import * as SecureStore from "expo-secure-store";
import { request } from "./api";
const key = "foode.notifications";
export async function setPush(enabled: boolean) {
  if (!enabled) {
    const token = await SecureStore.getItemAsync(key);
    if (token) await request("community", { action: "pushRemove", token });
    await SecureStore.deleteItemAsync(key);
    return;
  }
  const projectId =
    Constants.easConfig?.projectId ||
    Constants.expoConfig?.extra?.eas?.projectId;
  if (!projectId || !Device.isDevice)
    throw Error("需要配置推送的正式版和真实设备");
  const notifications = await import("expo-notifications");
  if (Platform.OS === "android")
    await notifications.setNotificationChannelAsync("default", {
      name: "关注更新",
      importance: notifications.AndroidImportance.DEFAULT,
    });
  if (!(await notifications.requestPermissionsAsync()).granted)
    throw Error("请在系统设置中允许通知");
  const { data: token } = await notifications.getExpoPushTokenAsync({
    projectId,
  });
  await SecureStore.setItemAsync(key, token);
  await request("community", { action: "pushRegister", token });
}
