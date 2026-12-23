import { activeMember, redeemable } from '../membership';
import { isArticleNsfw } from '../article-visibility';

/**
 * 数据库行 → 领域模型（zod 声明形状）的映射。
 * 统一处理 BigInt / Decimal / Date 等 Prisma 类型，避免视图层再关心类型差异。
 */

type Row = Record<string, any>;

/** BigInt / 字符串数字 → number */
export function toNum(value: unknown): number {
  if (typeof value === 'bigint') return Number(value);
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Decimal / number → number（保留两位小数） */
export function toMoney(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

/** Date → ISO 字符串 */
export function toIso(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function ref(row: Row | null | undefined): { id: number; name: string } | null {
  if (!row) return null;
  return { id: toNum(row.id), name: String(row.name ?? '') };
}

/**
 * 文章内嵌的分类（Coser）精简视图。
 * 必须显式返回所有字段：categorySchema 的 id/name 为必填，
 * 用展开（spread）可空对象会让 id/name 变成可选，导致类型不匹配。
 */
function coserRef(row: Row | null | undefined) {
  if (!row) return null;
  return {
    id: toNum(row.id),
    name: String(row.name ?? ''),
    avatar: row.avatar ?? null,
    cover: row.cover ?? null,
    background: row.background ?? null,
    description: row.description ?? null,
    articleCount: toNum(row._count?.articles ?? row.articleCount),
    followCount: toNum(row.followCount),
    nsfwAllArticles: Boolean(row.nsfwAllArticles),
  };
}

function brief(row: Row | null | undefined) {
  if (!row) return null;
  return {
    id: toNum(row.id),
    username: row.username ?? '',
    nickname: row.nickname ?? null,
    avatar: row.avatar ?? null,
  };
}

/** 文章（含 Coser / 作品 / 角色 / 作者 / 图集 / 下载资源） */
export function mapArticle(
  row: Row,
  flags?: { isLiked?: boolean; isFavorited?: boolean },
  access: 'preview' | 'member' | 'redeemed' | 'admin' = 'preview',
  previewCount = 0,
) {
  const images: string[] = Array.isArray(row.images)
    ? row.images
        .slice()
        .sort((a: Row, b: Row) => toNum(a.sort) - toNum(b.sort))
        .map((item: Row) => String(item.url ?? ''))
        .filter(Boolean)
    : [];

  const locked = !!row.requireMembership &&
    (access === 'preview' || (access === 'redeemed' && !redeemable(row)));
  const visibleImages = locked ? images.slice(0, previewCount) : images;
  // 封面兜底：后台表单/采集没有显式填封面时 cover 为 null，
  // 但图集第一张天然就是封面。统一在这里补上，
  // 免得每个页面各自写 `cover || images[0]`（列表卡片写了、详情/下载/Coser 页漏写 → 空图位）。
  const cover = String(row.cover ?? '').trim() || images[0] || null;

  return {
    id: toNum(row.id),
    title: String(row.title ?? ''),
    summary: row.summary ?? null,
    content: locked ? null : row.content ?? null,
    cover,
    images: visibleImages,
    imageCount: images.length,
    views: toNum(row.views),
    likes: toNum(row.likes),
    favoriteCount: toNum(row.favoriteCount),
    commentCount: toNum(row.commentCount),
    downloadCount: Array.isArray(row.downloads) ? row.downloads.length : 0,
    status: row.status ?? null,
    type: row.type ?? null,
    isNsfw: isArticleNsfw(row),
    requireLogin: Boolean(row.requireLogin),
    requireFollow: Boolean(row.requireFollow),
    requirePayment: Boolean(row.requirePayment),
    requireMembership: Boolean(row.requireMembership),
    membershipLocked: locked && Boolean(images.length > visibleImages.length || row.downloads?.length || row.content),
    listRequireLogin: Boolean(row.listRequireLogin),
    viewPrice: toMoney(row.viewPrice),
    author: brief(row.author),
    coser: coserRef(row.coser),
    work: ref(row.work),
    character: ref(row.character),
    downloads: Array.isArray(row.downloads)
      ? row.downloads.map((item: Row) => ({
          id: toNum(item.id),
          type: item.type ?? 'other',
          url: access === 'admin' ? item.url ?? '' : '',
          password: access === 'admin' ? item.password ?? null : null,
          extractionCode: access === 'admin' ? item.extractionCode ?? null : null,
        }))
      : [],
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    isLiked: flags?.isLiked ?? false,
    isFavorited: flags?.isFavorited ?? false,
  };
}

/** 分类（Coser） */
export function mapCategory(row: Row) {
  const count = row._count?.articles;
  return {
    id: toNum(row.id),
    name: String(row.name ?? ''),
    slug: row.slug ?? null,
    description: row.description ?? null,
    avatar: row.avatar ?? null,
    cover: row.cover ?? null,
    background: row.background ?? null,
    articleCount: toNum(count ?? row.articleCount),
    followCount: toNum(row.followCount),
    sort: toNum(row.sort),
    status: row.status ?? null,
  };
}

/** 用户（含角色） */
export function mapUser(row: Row) {
  const member = activeMember({ isMember: !!row.isMember, membershipEnd: row.membershipEnd ?? null });
  const roles = Array.isArray(row.roles)
    ? row.roles.map((item: Row) => ({
        id: toNum(item.role?.id ?? item.id),
        name: String(item.role?.name ?? item.name ?? ''),
        label: item.role?.label ?? item.label ?? null,
        isActive: item.role?.isActive ?? item.isActive ?? true,
      }))
    : [];

  return {
    id: toNum(row.id),
    username: String(row.username ?? ''),
    nickname: row.nickname ?? null,
    email: row.email ?? null,
    phone: row.phone ?? null,
    avatar: row.avatar ?? null,
    description: row.description ?? null,
    wallet: toMoney(row.wallet),
    points: toNum(row.points),
    isMember: member,
    membershipStatus: member ? 'ACTIVE' : 'INACTIVE',
    membershipLevelName: member ? '会员' : null,
    membershipEndDate: toIso(row.membershipEnd),
    articleCount: toNum(row._count?.articles ?? row.articleCount),
    followerCount: toNum(row.followerCount),
    followingCount: toNum(row.followingCount),
    createdAt: toIso(row.createdAt),
    roles,
  };
}

/** 评论（含作者与子回复） */
export function mapComment(row: Row) {
  return {
    id: toNum(row.id),
    content: String(row.content ?? ''),
    images: Array.isArray(row.images) ? row.images : [],
    likes: toNum(row.likes),
    replyCount: Array.isArray(row.replies) ? row.replies.length : toNum(row.replyCount),
    status: row.status ?? null,
    rootId: row.rootId ? toNum(row.rootId) : null,
    parentId: row.parentId ? toNum(row.parentId) : null,
    createdAt: toIso(row.createdAt),
    author: row.user
      ? {
          id: toNum(row.user.id),
          username: row.user.username ?? null,
          nickname: row.user.nickname ?? null,
          avatar: row.user.avatar ?? null,
        }
      : row.author ?? null,
    parent: row.parent
      ? {
          id: toNum(row.parent.id),
          author: row.parent.user
            ? { nickname: row.parent.user.nickname ?? row.parent.user.username ?? null }
            : null,
        }
      : null,
    replies: Array.isArray(row.replies)
      ? row.replies.map((item: Row) => ({
          id: toNum(item.id),
          content: String(item.content ?? ''),
          likes: toNum(item.likes),
          createdAt: toIso(item.createdAt),
          parentId: item.parentId ? toNum(item.parentId) : null,
          author: item.user
            ? {
                id: toNum(item.user.id),
                username: item.user.username ?? null,
                nickname: item.user.nickname ?? null,
                avatar: item.user.avatar ?? null,
              }
            : null,
          // 二级回复要显示「回复了 @某人」，前端读的是 reply.parent.author.nickname。
          // 之前这里没有映射 parent，模板只能回退到「用户」占位。
          parent: item.parent
            ? {
                id: toNum(item.parent.id),
                author: item.parent.user
                  ? {
                      id: toNum(item.parent.user.id),
                      nickname: item.parent.user.nickname ?? item.parent.user.username ?? null,
                      avatar: item.parent.user.avatar ?? null,
                    }
                  : null,
              }
            : null,
        }))
      : [],
  };
}

/** 订单 */
export function mapOrder(row: Row) {
  return {
    id: toNum(row.id),
    orderNo: row.orderNo ?? null,
    amount: toMoney(row.amount),
    status: row.status ?? null,
    paymentMethod: row.paymentMethod ?? null,
    plan: row.plan ?? null,
    type: row.plan ? String(row.plan) : null,
    createdAt: toIso(row.createdAt),
    paidAt: toIso(row.paidAt),
    remark: row.remark ?? null,
    user: brief(row.user),
    article: row.article
      ? { id: toNum(row.article.id), title: row.article.title ?? null }
      : null,
  };
}

export { brief as mapUserBrief };
