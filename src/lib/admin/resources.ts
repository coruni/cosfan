import type { Translator } from '@/lib/i18n';
import type { BadgeVariant } from '@/components/ui/variants';

/**
 * 后台资源注册表。
 * 一份配置同时驱动：列表页（列 / 搜索 / 分页）、创建与编辑表单、删除确认、详情弹窗，
 * 以及 /api/admin/[resource] 的通用 CRUD 转发。
 */

export type ColumnType =
  | 'id'
  | 'text'
  | 'muted'
  | 'user'
  | 'image'
  | 'badge'
  | 'money'
  | 'date'
  | 'roles'
  | 'list'
  | 'thumb';

export type FieldType =
  | 'text'
  | 'email'
  | 'password'
  | 'textarea'
  | 'number'
  | 'select'
  | 'image'
  | 'datetime';

export interface StatusEntry {
  label: string;
  variant: BadgeVariant;
}

export interface AdminColumn {
  key: string;
  label: string;
  type?: ColumnType;
  class?: string;
  /** 长文本截断长度 */
  maxLength?: number;
  /** badge / list 类型的取值映射 */
  map?: Record<string, StatusEntry>;
  /** thumb 类型的缩略图字段 */
  imageKey?: string;
}

export interface AdminField {
  name: string;
  label: string;
  type: FieldType;
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  /** 动态选项来源（如 works）：由 AdminListView 在渲染前填充 options */
  optionsKey?: 'works';
  placeholder?: string;
}

/**
 * 「自动获取资料」配置。
 *
 * 点击后前端按 name 字段的值去 Bangumi 百科（动画/游戏/书籍/三次元）/ AniList / 微博 / X 查资料，把结果回填到表单。
 * target 决定查哪类实体，也决定接口需要的额外参数：
 *   - coser：只需名字
 *   - work：只需名字
 *   - character：还需要作品（优先取表单里的 workId，后端会翻成作品名）
 */
export interface AdminEnrich {
  target: 'coser' | 'work' | 'character';
  /** 接口返回字段 → 表单字段名；未列出的按同名回填 */
  map?: Record<string, string>;
}

export interface AdminResource {
  key: string;
  /** 上游基础路径 */
  path: string;
  /** 后台页面路由段，默认与 key 相同；如 categories 挂在 /dashboard/cosers 下 */
  route?: string;
  title: string;
  description: string;
  searchKey?: string;
  searchPlaceholder?: string;
  columns: AdminColumn[];
  createFields?: AdminField[];
  editFields?: AdminField[];
  detailColumns?: AdminColumn[];
  canCreate?: boolean;
  /** 新建走独立页面（如文章编辑器） */
  createHref?: string;
  canEdit?: boolean;
  canDelete?: boolean;
  /** 名称字段，用于删除确认文案 */
  nameKey?: string;
  /** 行内编辑跳转（文章编辑页等） */
  editHref?: (row: Record<string, unknown>) => string;
  /** 新建 / 编辑弹窗里的「自动获取资料」按钮；不配置则不显示 */
  enrich?: AdminEnrich;
}

/** 资源 key → 上游路径（通用 CRUD 接口用） */
export const ADMIN_PATHS: Record<string, string> = {
  users: '/user',
  categories: '/category',
  articles: '/article',
  characters: '/character',
  parodies: '/parody',
  orders: '/order',
  payments: '/payment/user',
  comments: '/comment',
  permissions: '/permission',
  roles: '/role',
  config: '/config',
};

function statusMap(t: Translator): Record<string, StatusEntry> {
  return {
    ACTIVE: { label: t('status.active'), variant: 'default' },
    INACTIVE: { label: t('status.inactive'), variant: 'secondary' },
    BANNED: { label: t('status.banned'), variant: 'destructive' },
    ENABLED: { label: t('status.active'), variant: 'default' },
    DISABLED: { label: t('status.inactive'), variant: 'secondary' },
    PUBLISHED: { label: t('status.published'), variant: 'default' },
    DRAFT: { label: t('status.draft'), variant: 'secondary' },
    VISIBLE: {label:t('status.published'),variant:'default'},
    HIDDEN: {label:t('status.banned'),variant:'destructive'},
    PENDING: { label: t('order.status.pending'), variant: 'secondary' },
    PAID: { label: t('order.status.paid'), variant: 'default' },
    SUCCESS: { label: t('order.status.paid'), variant: 'default' },
    CANCELLED: { label: t('order.status.cancelled'), variant: 'outline' },
    REFUNDED: { label: t('order.status.refunded'), variant: 'outline' },
    FAILED: { label: t('status.banned'), variant: 'destructive' },
    EXPIRED: { label: t('order.status.expired'), variant: 'outline' },
  };
}

function statusOptions(t: Translator) {
  return [
    { value: 'ACTIVE', label: t('status.active') },
    { value: 'INACTIVE', label: t('status.inactive') },
    { value: 'BANNED', label: t('status.banned') },
  ];
}

/** 构建全部资源定义（依赖 t，因此按语言动态生成） */
export function createResources(t: Translator): Record<string, AdminResource> {
  const map = statusMap(t);
  const coserNsfwField: AdminField = {
    name: 'nsfwAllArticles',
    label: t('categories.articleNsfw'),
    type: 'select',
    options: [
      { value: 'false', label: t('categories.followArticle') },
      { value: 'true', label: t('categories.allArticlesNsfw') },
    ],
    placeholder: t('categories.followArticle'),
  };

  return {
    users: {
      key: 'users',
      path: ADMIN_PATHS.users,
      title: t('users.title'),
      description: t('users.description'),
      searchKey: 'username',
      searchPlaceholder: t('users.searchPlaceholder'),
      nameKey: 'username',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'nickname', label: t('users.table.user'), type: 'user' },
        { key: 'email', label: t('users.table.email'), type: 'text' },
        { key: 'phone', label: t('users.table.phone'), type: 'text' },
        { key: 'roles', label: t('users.table.role'), type: 'roles' },
        { key: 'wallet', label: t('users.table.walletBalance'), type: 'money' },
        { key: 'status', label: t('users.table.status'), type: 'badge', map },
        { key: 'createdAt', label: t('users.table.registerTime'), type: 'date' },
      ],
      createFields: [
        { name: 'username', label: t('users.form.username'), type: 'text', required: true },
        { name: 'password', label: t('users.form.password'), type: 'password', required: true },
        { name: 'nickname', label: t('users.form.nickname'), type: 'text' },
        { name: 'email', label: t('users.table.email'), type: 'email' },
        { name: 'phone', label: t('users.table.phone'), type: 'text' },
      ],
      editFields: [
        { name: 'nickname', label: t('users.form.nickname'), type: 'text' },
        { name: 'email', label: t('users.table.email'), type: 'email' },
        { name: 'phone', label: t('users.table.phone'), type: 'text' },
        { name: 'avatar', label: t('users.form.avatar'), type: 'image' },
        { name: 'status', label: t('users.table.status'), type: 'select', options: statusOptions(t) },
        {
          name: 'membershipStatus',
          label: t('users.form.membershipStatus'),
          type: 'select',
          options: [
            { value: 'ACTIVE', label: t('users.form.member') },
            { value: 'INACTIVE', label: t('users.form.nonMember') },
          ],
        },
        {
          name: 'membershipExpiredAt',
          label: t('users.form.membershipExpiredAt'),
          type: 'datetime',
        },
        { name: 'wallet', label: t('users.form.walletBalance'), type: 'number' },
      ],
    },

    categories: {
      key: 'categories',
      route: 'cosers',
      path: ADMIN_PATHS.categories,
      title: t('categories.title'),
      description: t('categories.description'),
      searchKey: 'name',
      searchPlaceholder: t('categories.searchPlaceholder'),
      nameKey: 'name',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      // Coser：微博主页链接 / X 主页链接 / @handle / 名字 → 头像、背景、简介
      enrich: { target: 'coser' },
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'name', label: t('categories.table.name'), type: 'text' },
        { key: 'description', label: t('categories.table.description'), type: 'muted', maxLength: 40 },
        { key: 'avatar', label: t('categories.table.avatar'), type: 'image' },
        { key: 'articleCount', label: t('categories.table.articleCount'), type: 'text' },
        {
          key: 'nsfwAllArticles',
          label: coserNsfwField.label,
          type: 'badge',
          map: {
            true: { label: 'NSFW', variant: 'destructive' },
            false: { label: t('categories.followArticle'), variant: 'outline' },
          },
        },
        { key: 'sort', label: t('categories.table.sort'), type: 'text' },
      ],
      createFields: [
        { name: 'name', label: t('categories.form.name'), type: 'text', required: true },
        { name: 'description', label: t('categories.table.description'), type: 'textarea' },
        { name: 'avatar', label: t('categories.form.avatarUrl'), type: 'image' },
        { name: 'background', label: t('categories.form.backgroundUrl'), type: 'image' },
        { name: 'cover', label: t('categories.form.coverUrl'), type: 'image' },
        { name: 'sort', label: t('categories.table.sort'), type: 'number' },
        coserNsfwField,
      ],
      editFields: [
        { name: 'name', label: t('categories.form.name'), type: 'text', required: true },
        { name: 'description', label: t('categories.table.description'), type: 'textarea' },
        { name: 'avatar', label: t('categories.form.avatarUrl'), type: 'image' },
        { name: 'background', label: t('categories.form.backgroundUrl'), type: 'image' },
        { name: 'cover', label: t('categories.form.coverUrl'), type: 'image' },
        { name: 'sort', label: t('categories.table.sort'), type: 'number' },
        coserNsfwField,
      ],
    },

    articles: {
      key: 'articles',
      path: ADMIN_PATHS.articles,
      title: t('articles.title'),
      description: t('articles.description'),
      searchKey: 'title',
      searchPlaceholder: t('articles.searchPlaceholder'),
      nameKey: 'title',
      canCreate: true,
      createHref: '/dashboard/articles/new',
      canEdit: true,
      canDelete: true,
      editHref: (row) => `/dashboard/articles/${String(row.id)}/edit`,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'title', label: t('articles.table.article'), type: 'thumb', imageKey: 'cover' },
        { key: 'author', label: t('articles.table.author'), type: 'user' },
        { key: 'coser.name', label: t('articles.table.category'), type: 'text' },
        { key: 'work.name', label: t('parodyPage.title'), type: 'text' },
        { key: 'character.name', label: t('admin.characters.table.character'), type: 'text' },
        { key: 'views', label: t('articles.table.viewsLikesComments'), type: 'text' },
        { key: 'status', label: t('users.table.status'), type: 'badge', map: {...map,PENDING:{label:t('status.pendingReview'),variant:'secondary'}} },
        { key: 'createdAt', label: t('articles.table.createdAt'), type: 'date' },
      ],
    },

    characters: {
      key: 'characters',
      path: ADMIN_PATHS.characters,
      title: t('admin.characters.title'),
      description: t('admin.characters.description'),
      searchKey: 'name',
      searchPlaceholder: t('admin.characters.searchPlaceholder'),
      nameKey: 'name',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      // 角色：Bangumi 百科（含游戏）/ AniList 兜底 → 头像、背景、简介（需先选作品）
      enrich: { target: 'character' },
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'avatar', label: t('admin.characters.table.avatar'), type: 'image' },
        { key: 'name', label: t('admin.characters.table.character'), type: 'text' },
        { key: 'work.name', label: t('admin.characters.table.work'), type: 'text' },
        { key: 'description', label: t('admin.characters.table.description'), type: 'muted', maxLength: 40 },
        { key: 'articleCount', label: t('admin.characters.table.articles'), type: 'text' },
        { key: 'sort', label: t('admin.characters.table.sort'), type: 'text' },
      ],
      createFields: [
        { name: 'name', label: t('admin.characters.form.name'), type: 'text', required: true },
        { name: 'aliases', label: t('admin.aliases'), type: 'textarea' },
        {
          name: 'workId',
          label: t('admin.characters.form.work'),
          type: 'select',
          optionsKey: 'works',
          placeholder: t('admin.characters.form.workPlaceholder'),
        },
        { name: 'description', label: t('admin.characters.form.description'), type: 'textarea' },
        { name: 'avatar', label: t('admin.characters.form.avatar'), type: 'image' },
        { name: 'background', label: t('admin.characters.form.background'), type: 'image' },
        { name: 'sort', label: t('admin.characters.form.sort'), type: 'number' },
      ],
      editFields: [
        { name: 'name', label: t('admin.characters.form.name'), type: 'text', required: true },
        { name: 'aliases', label: t('admin.aliases'), type: 'textarea' },
        {
          name: 'workId',
          label: t('admin.characters.form.work'),
          type: 'select',
          optionsKey: 'works',
          placeholder: t('admin.characters.form.workPlaceholder'),
        },
        { name: 'description', label: t('admin.characters.form.description'), type: 'textarea' },
        { name: 'avatar', label: t('admin.characters.form.avatar'), type: 'image' },
        { name: 'background', label: t('admin.characters.form.background'), type: 'image' },
        { name: 'sort', label: t('admin.characters.form.sort'), type: 'number' },
      ],
    },

    parodies: {
      key: 'parodies',
      path: ADMIN_PATHS.parodies,
      title: t('admin.parodies.title'),
      description: t('admin.parodies.description'),
      searchKey: 'name',
      searchPlaceholder: t('admin.parodies.searchPlaceholder'),
      nameKey: 'name',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      // 作品：Bangumi 百科（动画/游戏/书籍/三次元）/ AniList 兜底 → 简介、封面、头像、背景
      enrich: { target: 'work' },
      columns: [
        { key: 'name', label: t('admin.parodies.table.work'), type: 'thumb', imageKey: 'cover' },
        { key: 'characters', label: t('admin.parodies.table.characters'), type: 'list' },
        { key: 'articleCount', label: t('admin.parodies.table.articles'), type: 'text' },
        { key: 'status', label: t('admin.parodies.table.status'), type: 'badge', map },
        { key: 'sort', label: t('admin.parodies.table.sort'), type: 'text' },
      ],
      createFields: [
        { name: 'name', label: t('admin.parodies.form.name'), type: 'text', required: true },
        { name: 'aliases', label: t('admin.aliases'), type: 'textarea' },
        { name: 'description', label: t('admin.parodies.form.description'), type: 'textarea' },
        { name: 'sort', label: t('admin.parodies.form.sort'), type: 'number' },
        {
          name: 'status',
          label: t('admin.parodies.form.status'),
          type: 'select',
          options: [
            { value: 'ENABLED', label: t('status.active') },
            { value: 'DISABLED', label: t('status.inactive') },
          ],
        },
        { name: 'cover', label: t('admin.parodies.form.cover'), type: 'image' },
        { name: 'avatar', label: t('admin.parodies.form.avatar'), type: 'image' },
        { name: 'background', label: t('admin.parodies.form.background'), type: 'image' },
      ],
      editFields: [
        { name: 'name', label: t('admin.parodies.form.name'), type: 'text', required: true },
        { name: 'aliases', label: t('admin.aliases'), type: 'textarea' },
        { name: 'description', label: t('admin.parodies.form.description'), type: 'textarea' },
        { name: 'sort', label: t('admin.parodies.form.sort'), type: 'number' },
        {
          name: 'status',
          label: t('admin.parodies.form.status'),
          type: 'select',
          options: [
            { value: 'ENABLED', label: t('status.active') },
            { value: 'DISABLED', label: t('status.inactive') },
          ],
        },
        { name: 'cover', label: t('admin.parodies.form.cover'), type: 'image' },
        { name: 'avatar', label: t('admin.parodies.form.avatar'), type: 'image' },
        { name: 'background', label: t('admin.parodies.form.background'), type: 'image' },
      ],
    },

    orders: {
      key: 'orders',
      path: ADMIN_PATHS.orders,
      title: t('orders.title'),
      description: t('orders.description'),
      searchKey: 'orderNo',
      searchPlaceholder: t('orders.searchPlaceholder'),
      canCreate: false,
      canEdit: false,
      canDelete: false,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'orderNo', label: t('orders.table.orderNo'), type: 'text' },
        { key: 'article.title', label: t('orders.table.title'), type: 'muted', maxLength: 24 },
        { key: 'type', label: t('orders.table.type'), type: 'text' },
        { key: 'amount', label: t('orders.table.amount'), type: 'money' },
        { key: 'paymentMethod', label: t('orders.table.paymentMethod'), type: 'text' },
        { key: 'status', label: t('users.table.status'), type: 'badge', map },
        { key: 'createdAt', label: t('admin.payments.table.createdAt'), type: 'date' },
      ],
      detailColumns: [
        { key: 'orderNo', label: t('orders.table.orderNo'), type: 'text' },
        { key: 'type', label: t('orders.detail.orderType'), type: 'text' },
        { key: 'amount', label: t('orders.detail.orderAmount'), type: 'money' },
        { key: 'status', label: t('orders.detail.orderStatus'), type: 'badge', map },
        { key: 'paymentMethod', label: t('orders.table.paymentMethod'), type: 'text' },
        { key: 'user.id', label: t('orders.detail.userId'), type: 'text' },
        { key: 'createdAt', label: t('orders.detail.createdAt'), type: 'date' },
        { key: 'paidAt', label: t('orders.detail.paidAt'), type: 'date' },
        { key: 'remark', label: t('orders.detail.remark'), type: 'muted' },
      ],
    },

    payments: {
      key: 'payments',
      path: ADMIN_PATHS.payments,
      title: t('admin.payments.title'),
      description: t('admin.payments.description'),
      searchKey: 'orderNo',
      searchPlaceholder: t('admin.payments.searchPlaceholder'),
      canCreate: false,
      canEdit: false,
      canDelete: false,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'orderNo', label: t('admin.payments.table.orderNo'), type: 'text' },
        { key: 'user', label: t('admin.payments.table.user'), type: 'user' },
        { key: 'amount', label: t('admin.payments.table.amount'), type: 'money' },
        { key: 'paymentMethod', label: t('admin.payments.table.method'), type: 'text' },
        { key: 'status', label: t('admin.payments.table.status'), type: 'badge', map },
        { key: 'createdAt', label: t('admin.payments.table.createdAt'), type: 'date' },
      ],
      detailColumns: [
        { key: 'orderNo', label: t('admin.payments.table.orderNo'), type: 'text' },
        { key: 'tradeNo', label: t('admin.payments.table.tradeNo'), type: 'text' },
        { key: 'amount', label: t('admin.payments.table.amount'), type: 'money' },
        { key: 'paymentMethod', label: t('admin.payments.table.method'), type: 'text' },
        { key: 'status', label: t('admin.payments.table.status'), type: 'badge', map },
        { key: 'createdAt', label: t('admin.payments.table.createdAt'), type: 'date' },
        { key: 'paidAt', label: t('orders.detail.paidAt'), type: 'date' },
      ],
    },

    comments: {
      key: 'comments',
      path: ADMIN_PATHS.comments,
      title: t('admin.comments.title'),
      description: t('admin.comments.description'),
      searchKey: 'content',
      searchPlaceholder: t('admin.comments.searchPlaceholder'),
      nameKey: 'content',
      canCreate: false,
      canEdit: true,
      canDelete: true,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'content', label: t('admin.comments.table.content'), type: 'text', maxLength: 40 },
        { key: 'author', label: t('admin.comments.table.author'), type: 'user' },
        { key: 'article.title', label: t('admin.comments.table.article'), type: 'muted', maxLength: 20 },
        { key: 'likes', label: t('admin.comments.table.likes'), type: 'text' },
        { key: 'replyCount', label: t('admin.comments.table.replies'), type: 'text' },
        { key: 'status', label: t('admin.comments.table.status'), type: 'badge', map: {...map,PENDING:{label:t('status.pendingReview'),variant:'secondary'}} },
        { key: 'createdAt', label: t('admin.comments.table.createdAt'), type: 'date' },
      ],
      editFields: [
        { name: 'content', label: t('admin.comments.form.content'), type: 'textarea', required: true },
        {
          name: 'status',
          label: t('admin.comments.form.status'),
          type: 'select',
          options: [
            { value: 'VISIBLE', label: t('status.published') },
            { value: 'PENDING', label: t('status.pendingReview') },
            { value: 'HIDDEN', label: t('status.banned') },
          ],
        },
      ],
    },

    permissions: {
      key: 'permissions',
      path: ADMIN_PATHS.permissions,
      title: t('admin.permissions.title'),
      description: t('admin.permissions.description'),
      searchKey: 'name',
      searchPlaceholder: t('admin.permissions.searchPlaceholder'),
      nameKey: 'name',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'name', label: t('admin.permissions.table.name'), type: 'text' },
        { key: 'description', label: t('admin.permissions.table.description'), type: 'muted' },
      ],
      createFields: [
        { name: 'name', label: t('admin.permissions.form.name'), type: 'text', required: true },
        { name: 'description', label: t('admin.permissions.form.description'), type: 'textarea' },
      ],
      editFields: [
        { name: 'name', label: t('admin.permissions.form.name'), type: 'text', required: true },
        { name: 'description', label: t('admin.permissions.form.description'), type: 'textarea' },
      ],
    },

    roles: {
      key: 'roles',
      path: ADMIN_PATHS.roles,
      title: t('admin.roles.title'),
      description: t('admin.roles.description'),
      searchKey: 'name',
      searchPlaceholder: t('admin.roles.searchPlaceholder'),
      nameKey: 'name',
      canCreate: true,
      canEdit: true,
      canDelete: true,
      columns: [
        { key: 'id', label: 'ID', type: 'id' },
        { key: 'name', label: t('admin.roles.table.name'), type: 'text' },
        { key: 'displayName', label: t('admin.roles.table.displayName'), type: 'text' },
        { key: 'description', label: t('admin.roles.table.description'), type: 'muted' },
        { key: 'permissions', label: t('admin.roles.table.permissions'), type: 'list' },
        { key: 'status', label: t('admin.roles.table.status'), type: 'badge', map },
      ],
      createFields: [
        { name: 'name', label: t('admin.roles.form.name'), type: 'text', required: true },
        { name: 'displayName', label: t('admin.roles.form.displayName'), type: 'text' },
        { name: 'description', label: t('admin.roles.form.description'), type: 'textarea' },
      ],
      editFields: [
        { name: 'name', label: t('admin.roles.form.name'), type: 'text', required: true },
        { name: 'displayName', label: t('admin.roles.form.displayName'), type: 'text' },
        { name: 'description', label: t('admin.roles.form.description'), type: 'textarea' },
      ],
    },
  };
}

/** 读取 a.b.c 形式的嵌套值 */
export function pick(row: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, row);
}
