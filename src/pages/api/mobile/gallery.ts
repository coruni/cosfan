import type { APIRoute } from "astro";
import { PUBLIC_ARTICLE,SFW_ARTICLE } from "@/lib/article-visibility";
import { getSession } from "@/lib/auth/context";
import { redeemable } from "@/lib/membership";
import {
  applyNsfwMedia,
  getArticle,
  getPublicConfig,
  recordArticleView,
} from "@/lib/api/endpoints";
import { getDb } from "@/lib/db/client";
import { articleSearch } from "@/lib/db/search";
import { thumbUrl } from "@/lib/media/thumb-url";
import { allowAppView } from "@/lib/visit-filter";

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const { url } = context;
  const params = url.searchParams;
  const id = params.get("id");
  const q = params.get("q")?.trim() || "";
  const page = Number(params.get("page") ?? 1);
  if (
    (id !== null &&
      (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id)))) ||
    !Number.isInteger(page) ||
    page < 1 ||
    page > 10000 ||
    q.length > 80
  ) {
    return Response.json({ error: "invalid_query" }, { status: 400 });
  }
  const db = getDb();
  if (!db) return Response.json({ error: "unavailable" }, { status: 503 });
  const { auth, user } = await getSession(context);
  const send = (data: object, status = 200) =>
    Response.json(data, {
      status,
      headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
    });
  const scope = params.get("scope");
  const ref = params.get("ref");
  if (
    scope &&
    (!ref ||
      !/^\d{1,15}$/.test(ref) ||
      !["cosers", "works", "characters"].includes(scope))
  )
    return send({ error: "invalid_scope" }, 400);
  const where = {
    status: "PUBLISHED",
    images: { some: {} },
    requirePayment: false,
    requireFollow: false,
    ...(!user
      ? { ...SFW_ARTICLE, listRequireLogin: false, requireLogin: false }
      : {}),
    ...(scope && ref
      ? {
          [scope === "cosers"
            ? "coserId"
            : scope === "works"
              ? "workId"
              : "characterId"]: BigInt(ref),
        }
      : {}),
  };
  const orderBy = [{ sort: "asc" }, { id: "asc" }] as const;
  if (id) {
    const a = await getArticle(id, auth);
    if (
      !a ||
      a.requireFollow ||
      a.requirePayment ||
      (!user && (a.requireLogin || a.listRequireLogin))
    )
      return send({ message: "图集不存在或无访问权限" }, 404);
    const cost =
      a.membershipLocked && redeemable(a)
        ? Number((await getPublicConfig()).membership_gallery_points) || 0
        : 0;
    if (user && await allowAppView(context.request, user.id, a.id)) {
      await recordArticleView(a.id, auth);
    }
    const [history,publicRow,next,settings]=await Promise.all([
      user?db.browseHistory.findUnique({where:{userId_articleId:{userId:BigInt(user.id),articleId:BigInt(id)}}}):null,
      db.article.findFirst({where:{...PUBLIC_ARTICLE,id:BigInt(id)},select:{id:true}}),
      db.article.findFirst({where:{...where,id:{lt:BigInt(id)}},orderBy:{id:'desc'},select:{id:true}}),
      getPublicConfig()
    ]);
    const guest=publicRow&&!settings.content_list_require_login?await getArticle(id):null;
    return send({
      offline:!!guest && guest.images.length===a.images.length && guest.images.every((src,i)=>src===a.images[i]&&!guest.blurredImageIds?.[i]),
      nextId:next?.id.toString(),progress:history?.progress,
      title: a.title,
      summary: a.summary,
      total: a.imageCount,
      locked: !!a.membershipLocked,
      cost,
      liked: !!a.isLiked,
      favorited: !!a.isFavorited,
      likes: a.likes,
      comments: a.commentCount,
      downloads: a.downloadCount,
      images: a.images.map((src, i) => ({
        src,
        preview: thumbUrl(src, 960),
        thumb: thumbUrl(src, 320),
        imageId: a.blurredImageIds?.[i],
      })),
    });
  }
  const limit = 24;
  const rows = await db.article.findMany({
    where: q ? { AND: [where, articleSearch(q)] } : where,
    orderBy: [
      params.get("sort") === "hot" ? { views: "desc" } : { createdAt: "desc" },
      { id: "desc" },
    ],
    skip: (page - 1) * limit,
    take: limit + 1,
    select: {
      id: true,
      title: true,
      cover: true,
      requireMembership: true,
      coser: { select: { name: true } },
      images: { take: 1, orderBy: [...orderBy], select: { url: true } },
      _count: { select: { images: true } },
    },
  });
  const cards = rows.slice(0, limit).map((row) => ({
    id: String(row.id),
    title: row.title,
    name: row.coser?.name,
    count: row._count.images,
    vip: row.requireMembership,
    cover: row.cover || row.images[0]?.url,
    images: [] as string[],
  }));
  await applyNsfwMedia(cards, auth);
  return send({
    more: rows.length > limit,
    items: cards.map(({ id, title, name, count, cover, vip }) => ({
      id,
      title,
      name,
      count,
      vip,
      cover: thumbUrl(cover, 480),
    })),
  });
};
