import type { APIContext, APIRoute } from "astro";
import QRCode from "qrcode";
import { getSession } from "@/lib/auth/context";
import { logout } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { taskSummary, dayKey } from "@/lib/foode";
import { personalFeed } from "@/lib/feed";
import {
  getPublicConfig,
  getUserConfig,
  getOrders,
  getLikedArticles,
  getFavoritedArticles,
  getBrowseHistory,
  getComments,
  getArticle,
} from "@/lib/api/endpoints";
import { env } from "@/lib/env";
import { SFW_ARTICLE } from "@/lib/article-visibility";
import { characterSearch, workSearch } from "@/lib/db/search";
import { POST as upload } from "../upload";
import { thumbUrl } from "@/lib/media/thumb-url";
import { POST as login } from "../auth/login";
import { POST as register } from "../auth/register";
import { POST as code } from "../auth/send-code";
import { POST as reset } from "../auth/reset-password";
import { POST as password } from "../auth/change-password";
import { POST as profile } from "../profile/update";
import { POST as notifications } from "../settings/notifications";
import { POST as sensitive } from "../settings/nsfw-view";
import { POST as engage } from "../engagement";
import { POST as comment } from "../comments";
import { POST as community } from "../community";
import { POST as order } from "../vip/order";
import { GET as status } from "../vip/status";
import { POST as original } from "../article/original";

export const prerender = false;
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const send = (data: object, status = 200) =>
  Response.json(data, { status, headers });
const fail = (status: number, message: string) =>
  send({ ok: false, message }, status);
const unauthorized = () => fail(401, "请先登录");
const handlers = new Map<string, (ctx: APIContext) => Promise<Response>>(
  Object.entries({
    login,
    register,
    code,
    reset,
    password,
    profile,
    notifications,
    sensitive,
    engage,
    comment,
    community,
    order,
    original,
  }),
);

async function membership() {
  const config = await getPublicConfig();
  const plans = ["1m", "3m", "6m", "12m", "lifetime"]
    .map((plan) => ({
      plan,
      price: Number(config["membership_price_" + plan]),
    }))
    .filter((p) => p.price > 0);
  const methods: { paymentMethod: string; label: string; type?: string }[] = [];
  if (config.payment_alipay_enabled)
    methods.push({ paymentMethod: "ALIPAY", label: "支付宝" });
  if (config.payment_wechat_enabled)
    methods.push({ paymentMethod: "WECHAT", label: "微信扫码" });
  if (config.payment_epay_enabled) {
    const sub = [
      ["alipay", "支付宝"],
      ["wxpay", "微信"],
      ["usdt", "USDT"],
    ].filter(([key]) => config["payment_epay_" + key + "_enabled"]);
    for (const [type, label] of sub)
      methods.push({ paymentMethod: "EPAY", type, label: "易支付 · " + label });
    if (!sub.length) methods.push({ paymentMethod: "EPAY", label: "易支付" });
  }
  return {
    plans,
    methods,
    version:config.app_latest_version,download:config.app_download_url,
    registration: config.user_registration_enabled !== false,
    verifyEmail: !!config.user_email_verification,
    invite: !!config.invite_code_enabled,
    inviteRequired: !!config.invite_code_required,
  };
}

export const POST: APIRoute = async (ctx) => {
  const name = ctx.params.action || "";
  if (name === "avatar") {
    if (!(await getSession(ctx)).user) return unauthorized();
    if (Number(ctx.request.headers.get("content-length")) > 8 * 1024 * 1024)
      return fail(413, "头像文件过大");
    return upload(ctx);
  }
  if (
    ctx.request.headers.get("content-type")?.split(";")[0].trim() !==
    "application/json"
  )
    return fail(415, "请使用 JSON");
  if (name === "logout") {
    await logout(ctx.cookies);
    return send({ ok: true });
  }
  const handler = handlers.get(name);
  if (!handler) return fail(404, "接口不存在");
  if (
    !["login", "register", "code", "reset"].includes(name) &&
    !(await getSession(ctx)).user
  )
    return unauthorized();
  if (name === "community" || name === "order") {
    const body = await ctx.request
      .clone()
      .json()
      .catch(() => null);
    if (!body) return fail(400, "参数错误");
    if (
      name === "community" &&
      ![
        "read",
        "readAll",
        "invite",
        "revoke",
        "report",
        "claim",
        "pushRegister","pushRemove","checkIn","profileReward","readReward","dayPass","progress","follow","unfollow","hide","restore","folder","frame","redeemGallery",
      ].includes(body.action)
    )
      return fail(422, "不支持的操作");
    if (name === "order") {
      const { plans, methods } = await membership();
      if (
        !plans.some((p) => p.plan === body.plan && p.price === body.price) ||
        !methods.some(
          (m) => m.paymentMethod === body.paymentMethod && m.type === body.type,
        )
      )
        return fail(422, "套餐或渠道已调整，请刷新后重试");
    }
  }
  const res = await handler(ctx);
  if (res.ok && (name === "login" || name === "register")) {
    for (const [key, days] of [
      [env.cookie.access, 7],
      [env.cookie.refresh, 30],
    ] as const) {
      const value = ctx.cookies.get(key)?.value;
      if (value)
        ctx.cookies.set(key, value, {
          path: "/",
          maxAge: days * 86400,
          httpOnly: true,
          sameSite: "lax",
          secure: ctx.url.protocol === "https:",
        });
    }
  }
  if (name === "order" && res.ok) {
    const data = await res.json();
    if (data.action?.kind === "qrcode")
      data.qr = await QRCode.toDataURL(data.action.url, {
        width: 480,
        margin: 3,
      });
    return send(data);
  }
  res.headers.set("Cache-Control", "private, no-store");
  return res;
};

export const GET: APIRoute = async (ctx) => {
  const name = ctx.params.action;
  const sp = ctx.url.searchParams;
  const page = Number(sp.get("page") ?? 1),
    limit = 20;
  if (!Number.isInteger(page) || page < 1 || page > 10000)
    return fail(400, "页码无效");
  const { user, auth } = await getSession(ctx);
  const db = getDb();
  if (!db) return fail(503, "服务暂不可用");
  const paging = { page, limit };
  const args = {
    skip: (page - 1) * limit,
    take: limit + 1,
    orderBy: { id: "desc" as const },
  };
  const list = (rows: object[]) =>
    send({ items: rows.slice(0, limit), more: rows.length > limit });
  if (name === "account") {
    const options = await membership();
    if (!user) return send({ ...options, user: null });
    const {
      id,
      username,
      nickname,
      email,
      avatar,
      description,
      isMember,
      membershipEndDate,
      points,
      wallet,
    } = user;
    const prefs = await getUserConfig(auth);
    const unread = await db.message.count({
      where: { userId: BigInt(id), isRead: false },
    });
    return send({
      ...options,
      user: {
        id,
        username,
        nickname,
        email,
        avatar,
        description,
        isMember,
        membershipEndDate,
        points,
        wallet,
        unread,
      },
      prefs: {
        enableSystemNotification: prefs.enableSystemNotification !== false,
        enableCommentNotification: prefs.enableCommentNotification !== false,
        enableLikeNotification: prefs.enableLikeNotification !== false,
        nsfwView: prefs.nsfwView === true,
      },
    });
  }
  if (name === "comments") {
    const id = Number(sp.get("id"));
    if (!Number.isSafeInteger(id) || id < 1) return fail(400, "图集编号无效");
    const article = await getArticle(id, auth);
    if (
      !article ||
      (!user && (article.requireLogin || article.listRequireLogin))
    )
      return fail(404, "图集不可用");
    const items = await getComments(id, paging, auth);
    return send({ items, more: items.length === limit });
  }
  if (name === "cosers" || name === "works" || name === "characters") {
    const q = sp.get("q")?.trim().slice(0, 80);
    const visible = {
      status: "PUBLISHED",
      images: { some: {} },
      requireFollow: false,
      requirePayment: false,
      ...(!user
        ? { ...SFW_ARTICLE, requireLogin: false, listRequireLogin: false }
        : {}),
    };
    const common = { articles: { some: visible } };
    const select = {
      id: true,
      name: true,
      _count: { select: { articles: { where: visible } } },
    };
    const orderBy = [{ name: "asc" as const }, { id: "asc" as const }];
    const pageArgs = { ...args, orderBy, select };
    const rows =
      name === "cosers"
        ? await db.category.findMany({
            ...pageArgs,
            where: {
              ...common,
              status: "ENABLED",
              ...(q ? { name: { contains: q, mode: "insensitive" } } : {}),
            },
          })
        : name === "works"
          ? await db.work.findMany({
              ...pageArgs,
              where: {
                ...common,
                status: "ENABLED",
                ...(q ? workSearch(q) : {}),
              },
            })
          : await db.character.findMany({
              ...pageArgs,
              where: { ...common, ...(q ? characterSearch(q) : {}) },
            });
    const following = new Set(
      name === "cosers" && user
        ? (await db.foodeFollow.findMany({
            where: { userId: BigInt(user.id), coserId: { in: rows.map((r) => r.id) } },
            select: { coserId: true },
          })).map((f) => f.coserId)
        : [],
    );
    return list(
      rows.map((row) => ({
        id: String(row.id),
        title: row.name,
        following: name === "cosers" ? following.has(row.id) : undefined,
        count: row._count.articles,
      })),
    );
  }
  if (!user) return unauthorized();
  const userId = BigInt(user.id);
  switch (name) {
    case "tasks":
      return send(await taskSummary(db, userId));
    case "follows": {
      const rows = await db.foodeFollow.findMany({
        where: { userId },
        orderBy: [{ createdAt: "desc" }, { coserId: "desc" }],
        skip: args.skip,
        take: args.take,
        select: { coser: { select: { id: true, name: true } } },
      });
      return list(rows.map(({ coser }) => ({
        id: String(coser.id), title: coser.name, following: true,
      })));
    }
    case "feed": {
      const mode = sp.get("mode") || "following";
      if (!["following", "you", "folders", "hidden", "day", "week", "month", "random", "calendar"].includes(mode))
        return fail(400, "动态类型无效");
      const date = sp.get("date") || dayKey();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fail(400, "日期无效");
      const rows = await personalFeed(db, userId, mode, date, page);
      return send({
        items: rows.slice(0, 30).map((row) => ({ ...row, id: String(row.id) })),
        more: mode !== "random" && rows.length > 30,
      });
    }
    case "status": {
      const r = await status(ctx);
      r.headers.set("Cache-Control", "private, no-store");
      return r;
    }
    case "orders": {
      const r = await getOrders(paging, auth);
      return send({
        items: r.data.map(({ orderNo, plan, amount, status, createdAt }) => ({
          orderNo,
          plan,
          amount,
          status,
          createdAt,
        })),
        more: r.meta.total > page * limit,
      });
    }
    case "favorites":
    case "likes":
    case "history": {
      const query =
        name === "favorites"
          ? getFavoritedArticles
          : name === "likes"
            ? getLikedArticles
            : getBrowseHistory;
      const r = await query(paging, auth);
      return send({
        items: r.data.map((a) => ({
          id: String(a.id),
          title: a.title,
          count: a.imageCount,
          cover: thumbUrl(a.cover, 240),
        })),
        more: r.meta.total > page * limit,
      });
    }
    case "messages":
      return list(
        await db.message
          .findMany({
            ...args,
            where: { userId },
            select: {
              id: true,
              title: true,
              content: true,
              isRead: true,
              createdAt: true,
            },
          })
          .then((rows) => rows.map((r) => ({ ...r, id: String(r.id) }))),
      );
    case "points":
      return list(
        await db.pointsEntry.findMany({
          ...args,
          where: { userId },
          select: { name: true, points: true, createdAt: true },
        }),
      );
    case "activities":
      return list(
        (
          await db.pointsActivity.findMany({
            ...args,
            where: { isActive: true, type: "CLAIM" },
            select: { id: true, name: true, points: true },
          })
        ).map((r) => ({ ...r, id: String(r.id) })),
      );
    case "invites":
      return list(
        (
          await db.invite.findMany({
            ...args,
            where: { inviterId: userId },
            select: { id: true, code: true, usedAt: true },
          })
        ).map((r) => ({ ...r, id: String(r.id) })),
      );
    case "reports":
      return list(
        await db.report.findMany({
          ...args,
          where: { userId },
          select: { reason: true, status: true, createdAt: true },
        }),
      );
    default:
      return fail(404, "接口不存在");
  }
};
