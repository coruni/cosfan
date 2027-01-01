export const base = (
  process.env.EXPO_PUBLIC_API_URL || "https://www.foode.cc"
).replace(/\/$/, "");
export const savedKey = "saved:" + base;
export const url = (path: string) => new URL(path || "/logo.png", base).href;
export type Card = {
  id: string;
  title: string;
  name?: string;
  cover: string;
  count: number;
  vip?: boolean;
};
export type Photo = {
  src: string;
  preview: string;
  thumb: string;
  imageId?: string;
};
export type AlbumData = {
  offline?: boolean;
  local?: boolean;
  nextId?: string;
  progress?: number;
  title: string;
  images: Photo[];
  locked?: boolean;
  cost?: number;
  liked?: boolean;
  favorited?: boolean;
  likes?: number;
  comments?: number;
  downloads?: number;
  total?: number;
  summary?: string;
};
export type Method = { paymentMethod: string; type?: string; label: string };
export type Account = {
  version?: string;
  download?: string;
  user: null | {
    id: number;
    nickname?: string;
    username: string;
    email?: string;
    avatar?: string;
    description?: string;
    points: number;
    wallet: number;
    isMember: boolean;
    membershipEndDate?: string;
    unread: number;
  };
  prefs?: Record<string, boolean>;
  registration: boolean;
  verifyEmail: boolean;
  invite: boolean;
  inviteRequired: boolean;
  plans: { plan: string; price: number }[];
  methods: Method[];
};
export class RequestError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}
export async function request<T = { message?: string }>(
  path: string,
  body?: object,
  signal?: AbortSignal,
): Promise<T> {
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  if (signal?.aborted) cancel();
  signal?.addEventListener("abort", cancel);
  const timeout = setTimeout(cancel, 25000);
  try {
    const endpoint =
      path === "download-proof" ? "/api/download-proof" : "/api/mobile/" + path;
    const response = await fetch(base + endpoint, {
      credentials: "include",
      signal: ctrl.signal,
      method: body ? "POST" : "GET",
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
        ...(body instanceof FormData
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body:
        body instanceof FormData
          ? body
          : body
            ? JSON.stringify(body)
            : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      const reason = data?.errors
        ? [...new Set(Object.values(data.errors))].join(" · ")
        : data?.message;
      throw new RequestError(
        reason ||
          (response.status === 404
            ? "服务暂不可用，请确认移动端接口已部署"
            : "请求失败，请稍后重试"),
        response.status,
      );
    }
    return data as T;
  } catch (e) {
    if (e instanceof RequestError) throw e;
    throw new RequestError(
      ctrl.signal.aborted ? "请求超时，请重试" : "无法连接服务器，请检查网络",
      0,
    );
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}
export const load = <T>(query: string, signal: AbortSignal) =>
  request<T>("gallery?" + query, undefined, signal);
