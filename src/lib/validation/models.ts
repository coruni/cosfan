import { z } from 'zod';

/**
 * 领域模型 Zod schema。
 * 目标：
 * 1. 统一上游返回的不稳定结构（图片可能是 string 或 { url }）
 * 2. 在服务端完成校验，UI 只消费已规范化的数据
 * 3. 与 prisma/schema.prisma 的字段保持一致的命名
 */

const loose = z.looseObject({});

/** 图片既可能是字符串，也可能是 { url } 对象 */
export const imageUrlSchema = z
  .union([
    z.string(),
    z.object({ url: z.string().optional() }).transform((v) => v.url ?? ''),
  ])
  .transform((v) => (typeof v === 'string' ? v : v))
  .nullable()
  .optional();

export const imageListSchema = z
  .array(imageUrlSchema)
  .nullable()
  .optional()
  .transform((list) =>
    (list ?? [])
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((url) => url.length > 0),
  );

export const userBriefSchema = z
  .object({
    id: z.coerce.number().optional(),
    username: z.string().nullish(),
    nickname: z.string().nullish(),
    avatar: z.string().nullish(),
  })
  .loose();

export const categorySchema = z
  .object({
    id: z.coerce.number(),
    name: z.string().default(''),
    avatar: z.string().nullish(),
    cover: z.string().nullish(),
    background: z.string().nullish(),
    description: z.string().nullish(),
    articleCount: z.coerce.number().nullish(),
    followCount: z.coerce.number().nullish(),
    nsfwAllArticles: z.boolean().optional(),
  })
  .loose();

export const namedRefSchema = z
  .object({
    id: z.coerce.number(),
    name: z.string().default(''),
  })
  .loose();

export type Category = z.infer<typeof categorySchema>;

export const downloadItemSchema = z
  .object({
    id: z.coerce.number().optional(),
    type: z.string().nullish(),
    url: z.string().nullish(),
    password: z.string().nullish(),
    extractionCode: z.string().nullish(),
  })
  .loose();

export const articleSchema = z
  .object({
    id: z.coerce.number(),
    title: z.string().default(''),
    summary: z.string().nullish(),
    content: z.string().nullish(),
    cover: z.string().nullish(),
    images: imageListSchema,
    imageCount: z.coerce.number().nullish(),
    views: z.coerce.number().default(0),
    likes: z.coerce.number().default(0),
    favoriteCount: z.coerce.number().nullish(),
    commentCount: z.coerce.number().default(0),
    downloadCount: z.coerce.number().nullish(),
    status: z.string().nullish(),
    type: z.string().nullish(),
    isNsfw: z.coerce.boolean().nullish(),
    requireLogin: z.coerce.boolean().default(false),
    requireFollow: z.coerce.boolean().default(false),
    requirePayment: z.coerce.boolean().default(false),
    membershipLocked: z.boolean().optional(),
    requireMembership: z.coerce.boolean().default(false),
    listRequireLogin: z.coerce.boolean().nullish(),
    viewPrice: z.union([z.string(), z.number()]).nullish(),
    author: userBriefSchema.nullish(),
    coser: categorySchema.nullish(),
    work: namedRefSchema.nullish(),
    character: namedRefSchema.nullish(),
    downloads: z.array(downloadItemSchema).nullish(),
    createdAt: z.string().nullish(),
    updatedAt: z.string().nullish(),
    isLiked: z.coerce.boolean().nullish(),
    isFavorited: z.coerce.boolean().nullish(),
    /** 展示用：本次请求是否因未开启 NSFW 查看而对部分图用了烘焙模糊图 */
    nsfwBlurred: z.coerce.boolean().nullish(),
    /** 展示用：被模糊的原图 URL 列表（供前端「显示原图」引导/标记） */
    blurredImages: z.array(z.string()).nullish(),
    blurredImageIds: z.array(z.string().nullable()).optional(),
  })
  .loose();

export type Article = z.infer<typeof articleSchema>;

export const articleListSchema = z.array(articleSchema);

export const paginationMetaSchema = z
  .object({
    total: z.coerce.number().default(0),
    page: z.coerce.number().default(1),
    limit: z.coerce.number().default(20),
    totalPages: z.coerce.number().nullish(),
  })
  .loose();

export type PaginationMeta = z.infer<typeof paginationMetaSchema>;

export const paginatedSchema = <T extends z.ZodType>(item: T) =>
  z
    .object({
      data: z.array(item).default([]),
      meta: paginationMetaSchema.optional(),
    })
    .loose();

/** 站点公共配置：字段极多且后端会增删，使用宽松对象 */
export const siteConfigSchema = z
  .object({
    site_name: z.string().nullish(),
    site_subtitle: z.string().nullish(),
    site_description: z.string().nullish(),
    site_keywords: z.string().nullish(),
    site_logo: z.string().nullish(),
    site_favicon: z.string().nullish(),
    site_home_announcement: z.string().nullish(),
    site_download_page_content: z.string().nullish(),
    seo_home_keywords: z.string().nullish(),
    seo_article_page_keywords: z.string().nullish(),
    seo_long_tail_keywords: z.string().nullish(),
    seo_indexnow_enabled: z.boolean().nullish(),
    ad_homepage_content: z.string().nullish(),
    ad_homepage_position: z.string().nullish(),
    ad_article_top_content: z.string().nullish(),
    ad_article_bottom_content: z.string().nullish(),
    ad_global_content: z.string().nullish(),
    ad_global_position: z.string().nullish(),
    ad_global_style: z.string().nullish(),
    user_registration_enabled: z.boolean().nullish(),
    user_email_verification: z.boolean().nullish(),
    invite_code_enabled: z.boolean().nullish(),
    invite_code_required: z.boolean().nullish(),
    content_nsfw_blur_min_exposure: z.string().nullish(),
    turnstile_enabled: z.union([z.boolean(), z.string()]).nullish(),
    turnstile_site_key: z.string().nullish(),
    membership_preview_images: z.coerce.number().int().nonnegative().nullish(),
    membership_gallery_points: z.coerce.number().nullish(),
    membership_price_1m: z.coerce.number().nullish(),
    membership_price_3m: z.coerce.number().nullish(),
    membership_price_6m: z.coerce.number().nullish(),
    membership_price_12m: z.coerce.number().nullish(),
    membership_price_lifetime: z.coerce.number().nullish(),
    payment_alipay_enabled: z.coerce.boolean().nullish(),
    payment_wechat_enabled: z.coerce.boolean().nullish(),
    payment_epay_enabled: z.coerce.boolean().nullish(),
    payment_epay_alipay_enabled: z.coerce.boolean().nullish(),
    payment_epay_wxpay_enabled: z.coerce.boolean().nullish(),
    payment_epay_usdt_enabled: z.coerce.boolean().nullish(),
  })
  .loose();

export type SiteConfig = z.infer<typeof siteConfigSchema>;

export const roleSchema = z
  .object({
    id: z.coerce.number(),
    name: z.string().default(''),
    label: z.string().nullish(),
    isActive: z.boolean().nullish(),
  })
  .loose();

export const userSchema = z
  .object({
    id: z.coerce.number(),
    username: z.string().default(''),
    nickname: z.string().nullish(),
    email: z.string().nullish(),
    phone: z.string().nullish(),
    avatar: z.string().nullish(),
    description: z.string().nullish(),
    wallet: z.union([z.string(), z.number()]).nullish(),
    points: z.coerce.number().nullish(),
    isMember: z.coerce.boolean().nullish(),
    membershipStatus: z.string().nullish(),
    membershipLevelName: z.string().nullish(),
    membershipEndDate: z.string().nullish(),
    articleCount: z.coerce.number().nullish(),
    followerCount: z.coerce.number().nullish(),
    followingCount: z.coerce.number().nullish(),
    createdAt: z.string().nullish(),
    roles: z.array(roleSchema).nullish(),
  })
  .loose();

export type User = z.infer<typeof userSchema>;

export const commentSchema = z
  .object({
    id: z.coerce.number(),
    content: z.string().default(''),
    images: z.array(z.string()).nullish(),
    likes: z.coerce.number().default(0),
    replyCount: z.coerce.number().nullish(),
    status: z.string().nullish(),
    rootId: z.coerce.number().nullish(),
    parentId: z.coerce.number().nullish(),
    createdAt: z.string().nullish(),
    author: z
      .object({
        id: z.coerce.number().optional(),
        username: z.string().nullish(),
        nickname: z.string().nullish(),
        avatar: z.string().nullish(),
      })
      .loose()
      .nullish(),
    parent: z
      .object({
        id: z.coerce.number().optional(),
        author: z.object({ nickname: z.string().nullish() }).loose().nullish(),
      })
      .loose()
      .nullish(),
    replies: z.array(z.any()).nullish(),
  })
  .loose();

export type Comment = z.infer<typeof commentSchema>;

export const workDetailSchema = z
  .object({
    work: z
      .object({
        id: z.coerce.number(),
        name: z.string().default(''),
        description: z.string().nullish(),
        cover: z.string().nullish(),
        avatar: z.string().nullish(),
        articleCount: z.coerce.number().nullish(),
      })
      .loose(),
    characters: z
      .array(
        z
          .object({
            id: z.coerce.number(),
            name: z.string().default(''),
            aliases: z.string().optional(),
            avatar: z.string().nullish(),
            background: z.string().nullish(),
            articleCount: z.coerce.number().nullish(),
          })
          .loose(),
      )
      .default([]),
    cosers: z
      .array(
        z
          .object({
            id: z.coerce.number(),
            name: z.string().default(''),
            articleCount: z.union([z.string(), z.number()]).nullish(),
          })
          .loose(),
      )
      .default([]),
  })
  .loose();

export type WorkDetail = z.infer<typeof workDetailSchema>;

export const relatedArticlesSchema = z
  .object({
    sameCharacter: articleListSchema.optional(),
    sameWork: articleListSchema.optional(),
  })
  .loose();

export const orderSchema = z
  .object({
    id: z.coerce.number(),
    orderNo: z.string().nullish(),
    amount: z.union([z.string(), z.number()]).nullish(),
    status: z.string().nullish(),
    paymentMethod: z.string().nullish(),
    plan: z.string().nullish(),
    createdAt: z.string().nullish(),
    paidAt: z.string().nullish(),
    user: userBriefSchema.nullish(),
    article: z.object({ id: z.coerce.number(), title: z.string().nullish() }).loose().nullish(),
  })
  .loose();

export type Order = z.infer<typeof orderSchema>;

export { loose };
