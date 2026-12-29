import type { APIRoute } from "astro";
import { PUBLIC_ARTICLE } from "@/lib/article-visibility";
import { applyNsfwMedia } from "@/lib/api/endpoints";
import { getDb } from "@/lib/db/client";
import { articleSearch } from "@/lib/db/search";
import { thumbUrl } from "@/lib/media/thumb-url";

export const prerender = false;

export const GET: APIRoute = async ({ url }) => {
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
  const where = { ...PUBLIC_ARTICLE, images: { some: {} } };
  const orderBy = [{ sort: "asc" }, { id: "asc" }] as const;
  if (id) {
    const row = await db.article.findFirst({
      where: { ...where, id: BigInt(id) },
      select: {
        title: true,
        images: { orderBy: [...orderBy], select: { url: true } },
      },
    });
    if (!row) return Response.json({ error: "not_found" }, { status: 404 });
    const album = { images: row.images.map((i) => i.url) };
    await applyNsfwMedia([album]);
    return Response.json({
      title: row.title,
      images: album.images.map((src) => ({
        src,
        preview: thumbUrl(src, 960),
        thumb: thumbUrl(src, 320),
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
    cover: row.cover || row.images[0]?.url,
    images: [] as string[],
  }));
  await applyNsfwMedia(cards);
  return Response.json({
    more: rows.length > limit,
    items: cards.map(({ id, title, name, count, cover }) => ({
      id,
      title,
      name,
      count,
      cover: thumbUrl(cover, 480),
    })),
  });
};
