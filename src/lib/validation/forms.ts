import { z } from 'zod';

/** 表单 / 请求体校验（服务端统一入口，前端仅做轻量提示） */

export const loginSchema = z.object({
  account: z.string().trim().min(1, 'validation.enterUsernameOrEmail'),
  password: z.string().min(6, 'validation.passwordMinLength'),
});
export type LoginInput = z.infer<typeof loginSchema>;

export const registerSchema = z
  .object({
    username: z
      .string()
      .trim()
      .min(3, 'validation.usernameMinLength')
      .max(20, 'validation.usernameMaxLength'),
    email: z.string().trim().pipe(z.email('validation.validEmail').max(120)),
    password: z
      .string()
      .min(6, 'validation.passwordMinLength')
      .max(50, 'validation.passwordMaxLength'),
    // 二次确认密码由前端负责体验，接口层允许不传（便于脚本/第三方调用）
    confirmPassword: z.string().optional(),
    code: z.string().optional(),
    inviteCode: z.string().optional(),
  })
  .refine((data) => !data.confirmPassword || data.password === data.confirmPassword, {
    message: 'validation.passwordMismatch',
    path: ['confirmPassword'],
  });
export type RegisterInput = z.infer<typeof registerSchema>;

export const changePasswordSchema = z
  .object({
    oldPassword: z.string().min(1, 'validation.required'),
    newPassword: z.string().min(6, 'validation.passwordMinLength'),
    confirmPassword: z.string(),
  })
  .refine((data) => data.newPassword === data.confirmPassword, {
    message: 'validation.passwordMismatch',
    path: ['confirmPassword'],
  });

export const profileUpdateSchema = z.object({
  nickname: z.string().trim().max(50).optional(),
  bio: z.string().trim().max(500).optional(),
  avatar: z.string().trim().optional(),
});

export const notificationConfigSchema = z.object({
  enableSystemNotification: z.boolean().optional(),
  enableCommentNotification: z.boolean().optional(),
  enableLikeNotification: z.boolean().optional(),
});

export const commentCreateSchema = z.object({
  articleId: z.coerce.number().int().positive(),
  content: z.string().trim().min(1, 'validation.required').max(1000),
  parentId: z.preprocess(v=>v===''?undefined:v,z.coerce.number().int().positive().optional()),
});

export const articleCreateSchema = z.object({
  title: z.string().trim().min(1, 'validation.required').max(200),
  content: z.string().default(''),
  summary: z.string().max(500).optional(),
  cover: z.string().optional(),
  images: z.string().optional(),
  sort: z.coerce.number().default(0),
  coserId: z.coerce.number().int().positive('validation.required'),
  tagNames: z.array(z.string()).optional(),
  tagIds: z.array(z.coerce.number()).optional(),
  status: z.enum(['DRAFT', 'PUBLISHED']).default('DRAFT'),
  requireLogin: z.coerce.boolean().default(false),
  requireFollow: z.coerce.boolean().default(false),
  requirePayment: z.coerce.boolean().default(false),
  requireMembership: z.coerce.boolean().default(false),
  listRequireLogin: z.coerce.boolean().default(false),
  viewPrice: z.coerce.number().default(0),
  type: z.enum(['image', 'mixed']).default('mixed'),
  workId: z.coerce.number().optional(),
  characterId: z.coerce.number().optional(),
  isNsfw: z.coerce.boolean().default(false),
  downloads: z
    .array(
      z.object({
        id: z.coerce.number().optional(),
        type: z.string().default('other'),
        url: z.string().default(''),
        password: z.string().optional(),
        extractionCode: z.string().optional(),
      }),
    )
    .optional(),
});
export type ArticleCreateInput = z.infer<typeof articleCreateSchema>;

export const categoryCreateSchema = z.object({
  name: z.string().trim().min(1, 'validation.required').max(80),
  description: z.string().optional(),
  avatar: z.string().optional(),
  cover: z.string().optional(),
  background: z.string().optional(),
  sort: z.coerce.number().default(0),
  status: z.enum(['ENABLED', 'DISABLED']).default('ENABLED'),
});

export const workCreateSchema = z.object({
  name: z.string().trim().min(1, 'validation.required').max(120),
  description: z.string().optional(),
  cover: z.string().optional(),
  avatar: z.string().optional(),
  background: z.string().optional(),
  sort: z.coerce.number().default(0),
  status: z.enum(['ENABLED', 'DISABLED']).default('ENABLED'),
});

export const userCreateSchema = z.object({
  username: z.string().trim().min(3).max(50),
  nickname: z.string().optional(),
  password: z.string().min(6),
  email: z.email().optional().or(z.literal('')),
  phone: z.string().optional(),
  roleIds: z.array(z.coerce.number()).optional(),
  wallet: z.coerce.number().default(0),
});

export const membershipOrderSchema = z.object({
  plan: z.enum(['1m', '3m', '6m', '12m', 'lifetime']),
});

export const paymentCreateSchema = z.object({
  orderId: z.coerce.number().int().positive(),
  paymentMethod: z.enum(['ALIPAY', 'WECHAT', 'BALANCE', 'EPAY']),
  type: z.enum(['wxpay', 'alipay', 'usdt']).optional(),
  returnUrl: z.url().optional(),
});

export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const listQuerySchema = paginationQuerySchema.extend({
  keyword: z.string().optional(),
  sort: z.string().optional(),
  coserId: z.coerce.number().optional(),
  workId: z.coerce.number().optional(),
  characterId: z.coerce.number().optional(),
  nsfw: z.string().optional(),
  status: z.string().optional(),
});

/** 将 ZodError 转成 { field: messageKey } 便于表单回填 */
export function flattenIssues(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path.join('.') || '_';
    if (!out[key]) out[key] = issue.message;
  }
  return out;
}
