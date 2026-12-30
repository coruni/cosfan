# Foode · cosfan

已有站点升级请先阅读 [Foode 部署与运维](FOODE.md)，旧版数据库先备份和迁移，避免直接同步导致文章关联丢失。

[图片分级与双模型复核](docs/moderation.md)

[账号与社区功能升级说明](docs/community.md) · 包含数据库增量脚本、SMTP 设置与审核、积分、返佣规则。

[对外查询接口（Open API）](docs/open-api.md) · 外部采集器查询 Coser / 作品 / 角色 / 文章的只读接口，API Key 鉴权。

由 Next.js 16 + React 19 项目 1:1 迁移而来的 **Astro 7 全栈站点**。

- **零 React**：全部页面与组件使用 `.astro` + 原生 TypeScript 编写，未引入 React 岛屿，未套壳任何 React 组件源码
- **布局与样式保持一致**：shadcn/ui 设计令牌（oklch 变量、`@theme inline`、暗色变体）整体迁移，类名逐字对齐原 `cva` 字符串
- **单份页面实现 i18n**：`/en/*` 由中间件 `rewrite` 复用同一份页面，不存在 `pages/en/` 副本
- **全栈能力**：PostgreSQL + Prisma 7、Redis 缓存（缺省自动回退内存）、Zod 校验、Tailwind CSS 4

---

## 技术栈

| 层 | 选型 | 说明 |
| :-- | :-- | :-- |
| 框架 | Astro 7.5（`output: 'server'`） | 页面即服务端模板，交互用原生脚本 |
| 适配器 | `@astrojs/node` standalone | `node ./dist/server/entry.mjs` 常驻运行 |
| 样式 | Tailwind CSS 4（`@tailwindcss/vite`） | 不经 PostCSS，避免探到上层目录遗留配置 |
| 数据库 | PostgreSQL + Prisma 7 | schema 不写 `url`，走 `prisma.config.ts` + `@prisma/adapter-pg` |
| 缓存 | ioredis / 内存 Map | 未配置时使用内存，故障策略见下文 |
| 校验 | Zod 4 | `looseObject` + `safeParse`，上游字段漂移不回白屏 |
| 类型 | TypeScript 6 + `astro check` | 构建前零错误校验 |

**已移除的依赖**：`react`、`react-dom`、`@astrojs/react`、`@radix-ui/*`、`react-hook-form`、`@tanstack/react-query`、`sonner`、`cmdk`、`lucide-react`。

---

## 快速开始

```bash
npm install

# 1) 配置环境变量
cp .env.example .env

# 2) 建库建表（首次 / schema 变更后）
npm run db:push      # 建齐全部表（含关注、已读、统计、徽章等）
npm run db:foode    # 仅旧库兼容脚本（可选，新库无需执行）

# 3) 灌入种子数据（Coser / 作品 / 角色 / 文章 / 配置 / 管理员）
npm run seed         # admin / admin123 · editor / admin123 · demo / user123

# 4) 启动
npm run dev          # http://localhost:4321
npm run build        # 产物 ./dist
npm run preview
npm run check        # TypeScript 零错误校验
```

> 数据库需自行先创建：`CREATE DATABASE cosfan;`（表结构由 `db:push` 生成）

### 生产部署：默认系统配置自动补齐

站点名 / Logo / SEO 关键词 / 注册开关 / 会员价格等**默认系统配置**存在 `configs` 表里。
清单的唯一事实源是 `src/lib/config/defaults.json`（65 项），应用与脚本共用同一份数据。

生产环境**跑不到 `npm run seed`**（standalone 装的是 `npm ci --omit=dev`，`dotenv` / `prisma` 都在 devDependencies），
而 seed 又会连带灌入演示作品/文章，本来就不适合生产。所以：

> **应用在首个请求时会自动把缺失的默认配置写进数据库**（`src/lib/config/bootstrap.ts`）。
> - 只补**缺失**的键：管理员在后台改过的值不会被默认值覆盖
> - 幂等：多实例并发启动、反复重启都不会重复插入
> - 写库失败不会影响整站，下次请求自动重试
> - 未配置 `DATABASE_URL` 时静默跳过（页面仍可渲染）

日志里会出现一行确认：

```
[config] 已写入默认系统配置 64 项（共 65 项）
```

若想在开放流量前手动预填（只写系统配置，不碰业务数据）：

```bash
npm run config:ensure     # 等价于 node scripts/ensure-default-config.mjs
```

> 该脚本只依赖 `pg`（生产依赖），不依赖 dotenv / prisma，standalone 部署包里也带了它，
> 服务器上可直接 `node scripts/ensure-default-config.mjs`。

### 生产部署：创建唯一超级管理员

`npm run seed` 会写入三个**密码公开在源码里**的默认账户（`admin` / `admin123`、`editor` / `admin123`、`demo` / `user123`）。生产环境必须用强密码账户替换它们。

在根目录 `.env` 中填写凭据：

```bash
SUPER_ADMIN_USERNAME=your_admin
SUPER_ADMIN_PASSWORD=your_strong_password
SUPER_ADMIN_EMAIL=            # 可选
```

然后执行一次性引导：

```bash
npm run admin:create
```

脚本会完成四件事：

1. 确保 `super-admin` 角色存在，并授予**全部**权限
2. 创建（或重置）该超管账户并绑定 `super-admin` 角色
3. 把 seed 默认账户（`admin` / `editor` / `demo`）置为 `BANNED`，禁用登录
4. 在 `.env` 写入 `ADMIN_BOOTSTRAPPED=1` 标记

> 脚本**幂等**，可重复执行：账户已存在时只重置密码，不重复插入；被解除的默认账户会被重新禁用。凭据只从 `.env` 读取，脚本不生成也不打印明文密码。

生产运行（standalone）：

```bash
npm run build
HOST=0.0.0.0 PORT=4321 node ./dist/server/entry.mjs
```

> **重要**：`dist/` 是构建期产物，且 `.gitignore` 忽略了它 —— 部署时**必须在目标机上重新构建**，不能复用别处拷来的旧 `dist`。
> 若 `dist` 是用旧版 astro 构建的（manifest 缺 `entryModules` 字段），而运行时是 astro 7.5.1+，
> 启动会立刻抛 `TypeError: Cannot create proxy with a non-object as target or handler`。
> 部署前用 `npm run verify:dist` 静态自检，或直接 `rm -rf dist && npm run build && npm run verify:dist` 重建。

### 独立部署包 standalone（推荐，目标机需 Node）

把构建产物 + 依赖清单打成一个轻量目录（约 4.5 MB，**不含 node_modules**）。依赖在目标机现场安装，让 `sharp` 等原生模块按目标平台生成，避免跨平台二进制错配：

```bash
npm run build:standalone   # 自动先执行 npm run build，再打包，产出 ./release-standalone/
```

> `prebuild:standalone` 会强制跑一次全新 `astro build`，从根上杜绝"打包到构建一半的半成品"。
> 打包脚本内置两道闸：① 源 `dist/server/entry.mjs` 里若残留 `@@ASTRO_MANIFEST_REPLACE@@` 占位符（astro 注入 manifest 之前的状态）直接中止；② 复制完成后对发行目录再跑一次 `verify:dist`。
> 需要单独校验某个产物目录：`node scripts/verify-dist.mjs release-standalone/dist`。

`release-standalone/` 目录结构：

```
release-standalone/
├── install.bat / install.sh   首次部署：现场安装生产依赖
├── start.bat / start.sh       启动（未装依赖会提示先 install）
├── dist/                      Astro 产物（client + server）
├── scripts/                   生产辅助脚本（默认配置补齐）
├── src/lib/config/            默认系统配置清单（JSON）
├── package.json               依赖清单
├── package-lock.json          锁文件（可复现安装）
├── .env.example               配置模板
└── uploads/                   运行时可写目录
```

部署步骤：

1. 把整个 `release-standalone/` 目录拷到目标机（需 Node 22+）
2. 运行 `install.bat`（Linux/macOS 为 `sh install.sh`）——内部执行 `npm ci --omit=dev`，按本机平台安装原生模块
3. `cp .env.example .env` 后填写 `DATABASE_URL` 等配置，并在新库执行 `npm run db:push` 建表（建表需 dev 依赖，或带生产 `DATABASE_URL` 在开发机执行 `npx prisma db push --url ...`）；关注通知触发器由应用首个请求自动安装
4. 在目录内运行 `start.bat`（Linux/macOS 为 `sh start.sh`）
5. 用 `PORT` / `HOST` 环境变量改监听地址

> 依赖现场安装需要目标机能联网访问 npm；离线环境可先在同平台机器装好 node_modules 再拷贝。

> **默认系统配置不用手动灌**：应用首个请求时自动补齐（见上文「默认系统配置自动补齐」）。
> 想提前预填可执行 `node scripts/ensure-default-config.mjs`（只依赖 pg，部署包里已带）。

> 传输用现成压缩包：`release-standalone.tar.gz`（Linux/macOS，3.0 MB）与 `release-standalone.zip`（Windows，3.1 MB）。
> 解压后目录内即为 `release-standalone/` 的内容，直接跑 `install.sh` → `start.sh` 即可。

### 单文件二进制打包（目标机无需 Node）

把 Node 运行时 + 全部 JS 代码打进一个可执行文件，目标机不用装 Node、不用 `npm install`、不用 `node_modules`：

```bash
npm run build          # 1) 先构建 Astro 产物
npm run build:binary   # 2) 打包成二进制，产出 ./release/
```

`release/` 目录结构：

```
release/
├── cosfan-server.exe   # 单文件可执行（内嵌 Node 22 + 业务代码，约 91 MB）
├── start.bat           # Windows 启动脚本（Linux/macOS 为 start.sh）
├── .env.example        # 配置模板
├── dist/client/        # 静态资源（CSS/JS/图片，exe 从这里读取）
└── uploads/            # 运行时可写目录（用户上传内容）
```

部署步骤：

1. 把整个 `release/` 目录拷到目标机
2. `cp .env.example .env` 后填写 `DATABASE_URL` 等配置
3. 在 `release/` 目录内双击 `cosfan-server.exe`（或运行 `start.bat` / `sh start.sh`）
4. 用 `PORT` / `HOST` 环境变量改监听地址，例：`set PORT=8080 && cosfan-server.exe`

工作原理：`esbuild` 把 `dist/server/entry.mjs` 连同依赖打成一个 CJS 文件，再用 Node 22 的 **SEA（Single Executable Application）** 注入到 node 二进制中。配置与 `uploads/` 仍从 `process.cwd()` 读取，因此 exe 需与 `dist/`、`uploads/`、`.env` 同级。

> 限制：
> - **SEA 不支持跨平台编译**——需要在目标操作系统上构建（Windows 上构建出 `.exe`，Linux 上构建出无扩展名可执行文件）。
> - `sharp` 的原生 `.node` 模块无法内嵌，仅在「图片高斯模糊预处理」功能触发时按需加载；常规浏览、后台、上传不受影响。若目标机需要该功能，需另行安装对应平台的 sharp 原生包。

**两种方案怎么选：**

| | standalone（推荐） | 单文件二进制 |
| :-- | :-- | :-- |
| 目标机需 Node | 是（22+） | 否 |
| 产物体积 | ~4 MB（目录，不含依赖） | ~91 MB（单文件） |
| 依赖 | 目标机现场 npm ci（需联网） | 已内嵌，拷来即用 |
| sharp 图片处理 | 完整可用（按平台现场安装） | 原生模块无法内嵌 |
| 跨平台 | 无平台错配（现场装） | 需在目标平台打包 |

日常部署优先用 standalone：产物轻、无跨平台二进制错配、功能完整；只有在目标机装不了 Node 或不能联网时才用单文件二进制。

### 站点图标（favicon / og 图）

站点图标统一从 `public/logo.png`（透明底紫色猫耳 SVG 风格图）生成，脚本为 `scripts/gen-favicon.mjs`：

```bash
npm run gen:favicon     # 换 logo.png 后重新生成整套图标
```

产物（写入 `public/`）：

| 文件 | 用途 |
| :-- | :-- |
| `favicon.ico` | 浏览器标签（内嵌 16/24/32/48 多尺寸） |
| `favicon.svg` | 现代浏览器矢量图标（内嵌压缩后的 logo） |
| `favicon-16.png` / `favicon-32.png` | 传统 PNG favicon |
| `apple-touch-icon.png` | iOS 主屏（180×180，深紫底衬托） |
| `icon-192.png` / `icon-512.png` | PWA / Organization JSON-LD |
| `og-image.png` | 社交分享图（1200×630，深紫渐变） |

> logo 主体是紫色，凡需要衬底的场景（iOS 图标、og 图）一律用深紫黑背景 `#1b1636`，避免紫 on 紫导致剪影消融。`BaseLayout.astro` 已声明全部图标 link；`seo.ts` 的 `/og-image.png`、`/icon-192.png` 兜底引用也因此不再 404。

---

## npm 12 的 install scripts 策略

npm 11.16+ / 12 默认**阻止**依赖的 `preinstall` / `install` / `postinstall` 脚本（供应链安全），安装时会对未获批的包给出警告：

```text
npm warn install-scripts 3 packages have install scripts not yet covered by allowScripts
npm warn install-scripts   @prisma/engines@7.10.1 (postinstall)
npm warn install-scripts   esbuild@0.28.2 (postinstall)
npm warn install-scripts   prisma@7.10.1 (preinstall)
```

本项目已在 `package.json` 的 `allowScripts` 字段**按版本锁定**批准这三个包（它们的脚本分别负责下载数据库引擎、安装 esbuild 平台二进制、检查环境）：

```json
"allowScripts": {
  "@prisma/engines@7.10.1": true,
  "esbuild@0.28.2": true,
  "prisma@7.10.1": true
}
```

升级这些包时需同步更新版本号，否则脚本会被再次拦截。

> 想临时放行单个包：`npm install --allow-scripts=<pkg>`；
> 查看待审列表：`npm install-scripts ls`（需 npm 11.16+）。
> **不要**用 `--ignore-scripts` 或 `--dangerously-allow-all-scripts` —— 前者会让原生模块装不上，后者绕过全部审查。

---

## 环境变量

| 变量 | 必需 | 默认 | 说明 |
| :-- | :-: | :-- | :-- |
| `DATABASE_URL` | ✅ | — | PostgreSQL 连接串；数据层唯一数据源 |
| `PUBLIC_SITE_URL` | ✅ | `http://localhost:4321` | 站点对外地址，用于 canonical、`og:url`、`/sitemap.xml`、`/robots.txt` 和 `/llms.txt` |
| `REDIS_URL` | ⬜ | 空 | 留空时普通缓存使用内存，网页下载验证不可用 |
| `REDIS_ENCRYPTION_KEY` | ⬜ | 空 | 所有实例使用相同的 64 位十六进制随机密钥，未设置时敏感配置直接查库 |
| `REQUESTS_PER_MINUTE` | ⬜ | 600 | 每 IP 每分钟动态请求总量，0 关闭总量限制 |
| `REDIS_PREFIX` | ⬜ | `cosfan:` | 键前缀 |
| `CACHE_TTL` | ⬜ | `60` | 默认缓存秒数 |
| `X_BEARER_TOKEN` | ⬜ | 空 | X 官方 API v2；留空回退 fxtwitter 公共镜像 |
| `WEIBO_COOKIE` | ⬜ | 空 | 从浏览器复制 `weibo.com` 的 Cookie 请求头 |
| `WEIBO_MOBILE_COOKIE` | ⬜ | 空 | 从浏览器复制 `m.weibo.cn` 的 Cookie，用于移动端资料和按昵称搜索 |
| `WEIBO_SESSION_KEY` | ⬜ | 空 | 32 字节随机密钥的 Base64URL 编码，启用后台「系统设置 → 安全设置 → 微博连接」的加密保存 |
| `WEIBO_ACCESS_TOKEN` | ⬜ | 空 | 微博开放平台 access_token；配置后优先走官方 `users/show` 接口 |
| `BANGUMI_USER_AGENT` | ⬜ | `cosfan/0.1 (<site>)` | Bangumi v0 API 要求的可识别 UA |
| `ENRICH_TIMEOUT_MS` | ⬜ | `8000` | 单个外部补全请求超时 |
| `SUPER_ADMIN_USERNAME` | ⬜ | 空 | 一次性引导用的超管用户名，配合 `npm run admin:create` |
| `SUPER_ADMIN_PASSWORD` | ⬜ | 空 | 超管密码（至少 8 位）；脚本只读取、不生成 |
| `SUPER_ADMIN_EMAIL` | ⬜ | 空 | 超管邮箱，留空则不设置 |

变量集中由 `src/lib/env.ts` 收口并做类型化读取（先读 `process.env`，再回退解析项目根目录 `.env`），不在业务代码里散落 `import.meta.env`。

> 角色 / Coser 的外部资料补全是**可选增强**：未配置任何密钥也能工作（Bangumi 百科 + AniList 兜底 + fxtwitter）；
> 作品与角色以 Bangumi 百科为第一数据源，覆盖动画 / 游戏 / 书籍 / 三次元（同名条目按完整度与「游戏 > 动画 > 书籍 > 三次元」优先级选取），AniList 只作动画兜底；
> Coser 资料从 X 与微博获取，支持主页链接、`@handle` 或名字。按昵称搜索微博依赖移动端会话。后台可用 UID 测试指定域名的 Cookie，并单独保存。保存的值优先读取，表单不会回显 Cookie。
> 外部服务在部分网络下可能超时，失败会回退或返回明确错误，不影响文章正常发布。

> **不再有上游依赖**：原 NestJS 后端已完全移除，页面、接口、后台 CRUD 一律直连本地 PostgreSQL。
> 上传的图片按后台「存储设置」写入本地 `uploads/YYYY/MM/` 或轮询上传到多个 S3 后端，详见下文。

---

## 目录结构

```text
cosfan-astro/
├── prisma/schema.prisma          # 27 个模型（User / Article / Work / Character / Order / Config ...）
├── prisma.config.ts              # Prisma 7 配置入口（连接串在此注入）
├── scripts/seed.mjs              # 种子数据（幂等 upsert）：角色权限 / 用户 / Coser / 作品 / 文章 / 配置
├── scripts/create-super-admin.mjs # 一次性超管引导：读 .env 建超管 + 禁用 seed 默认账户
├── uploads/                      # 运行期上传目录（YYYY/MM），由 /uploads/[...path] 读取
├── public/                       # favicon、fonts/（可变字体）、robots.txt
└── src/
    ├── middleware.ts             # 语言重写 / device_id / 登录守卫 / 安全响应头
    ├── env.d.ts                  # App.Locals 类型声明
    ├── layouts/
    │   ├── BaseLayout.astro      # html 骨架、SEO、主题脚本、安全头占位
    │   ├── MainLayout.astro      # 前台壳（Sidebar + 顶栏 + 广告位）
    │   └── AdminLayout.astro     # 后台壳（可折叠侧边栏 + 移动端 Sheet）
    ├── pages/                    # 只做「取数 + 传参」，视图在 views/
    │   ├── index.astro
    │   ├── discover/  cosers/  article/[id]  search/  nsfw/
    │   ├── parody/[id]  download/cosplay/[id]
    │   ├── vip/  profile/  settings/  login  register
    │   ├── privacy-policy  user-agreement  404
    │   ├── dashboard/            # 后台 9 个资源 + 文章编辑 + 系统设置
    │   └── api/                  # 同源 BFF 路由（见表下说明）
    ├── views/                    # 页面级模板（约 17 个）
    │   └── admin/                # AdminListView / ArticleFormView / AdminSettingsView / DashboardHomeView
    ├── components/
    │   ├── ui/                   # shadcn 等价原语（Button/Card/Dialog/Table/Pagination/Icon ...）
    │   ├── article/              # ArticleCard / ArticleGrid / ArticleComments / ImageGallery
    │   ├── common/               # Breadcrumbs / EmptyState / SectionHeader / LegalDoc / AdSlot
    │   ├── layout/               # Sidebar / UserMenu
    │   └── seo/JsonLd.astro
    ├── scripts/                  # 客户端原生 TS（构建时打包，零框架）
    │   ├── interactions.ts       # data-ajax-form / data-autosubmit / 主题 / 下拉 / Sheet
    │   ├── gallery.ts  image-crop.ts  download-proof.ts
    │   ├── admin-form.ts         # 后台行操作、上传、删除确认
    │   └── article-form.ts       # 文章表单：图集增删、下载资源、作品→角色级联
    ├── lib/
    │   ├── api/endpoints.ts      # 数据访问层：全部走本地 Prisma（读写 + 缓存策略）
    │   ├── api/auth-context.ts    # 认证上下文类型
    │   ├── api/parse.ts          # safeParse 安全解析
    │   ├── api/handler.ts        # 表单读取 / 字段错误翻译 / localeOf
    │   ├── auth/                 # password（bcrypt）+ session-store + session + context + guard
    │   ├── cache/                # index（统一入口）+ redis.ts + memory.ts
    │   ├── db/client.ts          # Prisma 单例（pg adapter）
    │   ├── db/mappers.ts         # BigInt / Decimal / Date → JSON 友好值
    │   ├── validation/           # models.ts（模型）+ forms.ts（表单）
    │   ├── admin/resources.ts    # 后台资源注册表（列/字段/权限/路由）
    │   ├── layout.ts             # 全站容器宽度（pageContainer）
    │   ├── i18n/index.ts         # t() / stripLocale / localePath
    │   └── format.ts seo.ts page.ts constants.ts utils.ts
    ├── messages/{zh,en}.json     # 全部文案（扁平 key）
    └── styles/globals.css        # 设计令牌 + @theme inline + 基础层
```

**`pages/` 与 `views/` 分离**：`pages/*.astro` 只负责鉴权、取数、拼参数；`views/*.astro` 负责整页结构。这样同一份视图可以被两种路由复用（例如 `/` 与 `/en`）。

---

## i18n 方案（重点）

不使用 Astro 的 `i18n` 配置块，也不用 `pages/en/**` 双份副本：

1. 中间件从 `URL.pathname` 判断语言：首段是 `en` → 英文，否则默认中文；
2. 英文请求 `context.rewrite('/vip?x=1')`，**内部重写**到同一份页面，浏览器地址栏仍是 `/en/vip`；
3. `Astro.originPathname` 保留原始路径，用于生成当前语言下的链接与 canonical；
4. `t(key, params)` 读 `src/messages/{locale}.json`，key 缺失时回退中文并原样返回 key（便于发现漏翻）；
5. 所有 AJAX 表单都带 `<input type="hidden" name="locale">`，API 侧用 `localeOf(context, body)` 决定返回哪国语言的校验错误。

结果：**页面实现只有一份**，新增语言只需加一个 `messages/xx.json` 并在 `LOCALES` 注册。

---

## 缓存与降级

`src/lib/cache/index.ts` 管理共享连接，普通缓存使用 `cached(key, ttl, loader)` / `cacheInvalidate(prefix)`：

| 场景 | 行为 |
| :-- | :-- |
| 配置了 `REDIS_URL` 且连接成功 | 共享 Redis 连接，断开后按需重连，失败冷却 2 秒 |
| 未配置 `REDIS_URL` | 直接用进程内 `Map`（TTL + LRU 上限） |
| Redis 连不上 / 运行期报错 | 普通读取直接查库，下载验证和账户限流返回 503，邮件验证码由数据库继续限流 |
| `loader` 抛错 | 不写缓存，异常上抛由页面兜底 |
| 任意 `get/set/del/flushPrefix` 异常 | 吞掉异常，按缓存未命中处理 |

缓存键统一由 `cacheKey` 生成（`config:public`、`article:list:*`、`cosers:*` …），写操作后按前缀批量失效。

- 站点总限流跳过静态资源目录、上传文件读取、缩略图、支付回调与健康检查。登录每 IP 每分钟 30 次，注册、重置密码和改密各 10 次，移动端与网页共用。反向代理必须让服务器获得真实客户端地址。总限流在 Redis 故障时跳过。
- 生产多实例配置相同的 Redis 地址、前缀与加密密钥。用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"` 生成密钥。支付、存储、采集、Open API 和用户偏好加密缓存 30 秒。后台保存时按前缀失效，失效失败时以 TTL 为准。
- PostgreSQL 保存会话、验证码、访问统计、媒体记录和 S3 用量。Redis 缓存会话失效标记、邮件发送冷却和统计查询结果。有效会话每次仍查库。媒体上传、远程图片、缩略图和烘焙使用 Redis 租约合并并发工作，文件仍需共享存储。Redis 不可用时媒体去重退回本机，S3 用量预占暂停。
- Redis 需要 GET、SET、DEL、INCR、EXPIRE、SCAN、EVAL 和 PING 权限。使用独立环境前缀，避免与其他应用共用键空间。配置 REDIS_URL 后，`npm test` 会使用隔离的测试前缀进行集成测试。

---

## 数据与校验

- **Prisma**：27 个模型覆盖用户/角色/权限、文章/图集/标签/分类/评论/点赞/收藏/浏览历史、作品/角色、订单/支付/钱包/积分、配置/邀请/举报/消息/会话/轮播。`prisma/schema.prisma` 中不写 `url`，连接串由 `prisma.config.ts` 注入，运行时用 `@prisma/adapter-pg`。
- **数据访问层**：`lib/api/endpoints.ts` 全部改为本地 Prisma 查询，`db/mappers.ts` 统一把 `BigInt / Decimal / Date` 转成 JSON 友好值，视图层不再感知 Prisma 类型。
- **Zod 双层**：`lib/validation/models.ts` 声明领域模型形状（`looseObject`，未知字段忽略、类型不符回退空值）；`lib/validation/forms.ts` 校验用户提交。
- **会话**：`sessions` 表存服务端会话，cookie 只放 32 字节 hex 的 sid，30 天 TTL，剩余 <7 天自动续期；密码用 bcryptjs（cost 10）。
- **无数据时降级**：列表页以空数据渲染（空态、区块隐藏），详情页（文章 / Coser / 作品 / 下载）在**同一 URL** 返回 404 视图，不做跳转。
- **404 语义**：状态码一律在页面 frontmatter 里设置（`Astro.response.status = 404`）。Astro 组件中 `return Astro.redirect()` 无效，且流式输出后再改状态码会抛 `ResponseSentError`，因此守卫与 404 判断只放在 `pages/` 层。

---

## 图片存储：本地 / 多 S3 轮询

所有图片上传（`/api/upload`、`/api/ingest/upload`、后台文章/头像上传、NSFW 烘焙派生图）
最终都走 `src/lib/storage/`，由 `configs` 表里的三个键控制（后台「系统设置 → 存储设置」）：

| 配置键 | 默认 | 说明 |
| :-- | :-- | :-- |
| `storage_mode` | `local` | `local` 写本地 `uploads/`；`s3` 走多 S3 轮询 |
| `storage_s3_backends` | `[]` | S3 后端列表 JSON（含访问密钥，仅管理员可见） |
| `storage_s3_fallback_local` | `true` | 所有 S3 已满/不可用时是否回退本地 `uploads/` |

后端 JSON 示例：

```json
[
  {
    "id": "s3-a",
    "name": "主存储",
    "endpoint": "https://s3.us-east-1.amazonaws.com",
    "region": "us-east-1",
    "bucket": "cosfan-media",
    "access_key": "AKIA...",
    "secret_key": "...",
    "public_base": "https://cdn.example.com",
    "quota_mb": 10240,
    "prefix": "uploads",
    "force_path_style": true,
    "acl": "public-read"
  },
  {
    "id": "s3-b",
    "name": "备用存储",
    "endpoint": "https://minio.example.com",
    "region": "us-east-1",
    "bucket": "media",
    "access_key": "minioadmin",
    "secret_key": "minioadmin",
    "quota_gb": 100,
    "force_path_style": true
  }
]
```

- **轮询**：每次上传从上次位置的下一个后端开始挑；选中后游标前移，下一次换下一个。
- **配额**：`quota_mb` / `quota_gb` / `quota_bytes` 任一即可，`0` 或不填 = 不限。
  首次使用某后端时用 `ListObjectsV2` 校准已有用量，之后按上传字节累计；
  状态存 `configs` 表保留键 `storage_state_usage`（group=`storage_state`，不显示在设置页）。
  删除这一行可重置用量统计与 10 分钟“已满”冷却。
- **满了就换**：上传前发现 `已用 + 本次 > 配额` 直接跳过该后端；上传收到 HTTP 507 或
  配额/空间不足类错误（`QuotaExceeded` / `StorageFull` 等）时把该后端冷却 10 分钟并换下一个重试。
- **全部不可用**：按 `storage_s3_fallback_local` 回退本地 `uploads/`（返回 `/uploads/...`），
  或直接让上传失败（`false`）。
- **公开访问**：`public_base` 是图片对外访问前缀（如 CDN 域名）；留空则按
  `endpoint/bucket` 推导。bucket 需要允许公开读，或按服务商要求填 `acl`。
- **本地读取**：`src/pages/uploads/[...path].ts` 负责读取本地 `uploads/`（路径穿越防护 + 一年强缓存），
  本地模式和 S3 回退都依赖它。
- **接口**：`POST /api/ingest/upload`、`POST /api/upload` 返回值不变，仍是 `{ ok, url }`；
  `url` 可能是 `/uploads/...` 或 S3 绝对地址，工具端无需改动。

---

## 后台通用 CRUD

9 个资源（users / categories / articles / parodies / orders / payments / comments / permissions / roles）共用一套实现：

```text
lib/admin/resources.ts      →  一段配置描述列、表单字段、权限、路由
views/admin/AdminListView   →  按 column.type / field.type 分支渲染表格、搜索、四个 Dialog
pages/dashboard/<name>.astro→  4 行薄壳：守卫 + 取数 + 渲染
pages/api/admin/[resource]  →  统一承接 _action=create|update|delete，写入本地数据库
```

新增一个资源 = 在 `resources.ts` 加一段配置 + 4 行页面，无需新增模板或接口文件。

文章（articles）例外，走专用 `ArticleFormView` + `scripts/article-form.ts`：图集增删排序上传、下载资源行编辑、作品 → 角色级联、权限开关，均以 `data-*` 驱动并由原生脚本处理。

---

## 路由清单

**前台**

| 路径 | 说明 |
| :-- | :-- |
| `/` | 首页（轮播、推荐、最新、榜单） |
| `/discover` | 发现流 |
| `/cosers`、`/cosers/[id]` | Coser 列表 / 详情 |
| `/article/[id]` | 文章详情 + 评论 + 相关推荐 |
| `/search` | 搜索（标题 / Coser / 作品 / 角色，附 Coser 与角色建议） |
| `/nsfw` | NSFW 专区（未登录显示锁定卡） |
| `/parody` | 作品浏览（作品卡片 + 关联角色头像/昵称） |
| `/parody/[id]` | 作品详情 + 角色筛选 + 图集分页 |
| `/download/cosplay/[id]` | 下载页（本地 PoW → 网盘链接 / 提取码复制） |
| `/vip` | 会员套餐（按配置过滤价格、三种支付方式） |
| `/profile` | 个人中心（资料/统计/历史/点赞/收藏，头像裁剪上传） |
| `/settings` | 设置（账号安全、会员、主题、语言、通知开关） |
| `/login`、`/register` | 登录 / 注册（含验证码） |
| `/privacy-policy`、`/user-agreement` | 法务文档（8 个 section，共用 `LegalDoc`） |
| `/404` | 未找到（服务端返回 404 状态码） |

以上全部支持 `/en` 前缀。

**后台**：`/dashboard`、`/dashboard/{users,cosers,articles,characters,parodies,orders,payments,comments,permissions,roles,settings}`、`/dashboard/articles/new`、`/dashboard/articles/[id]/edit`。

**BFF 接口**（同源，浏览器只与本服务通信）

```text
POST /api/auth/{login,register,logout,send-code,change-password}
POST /api/profile/update        POST /api/settings/notifications
POST /api/vip/order             POST /api/comments
POST /api/upload                POST /api/download-proof
POST /api/admin/[resource]      PATCH /api/admin-config/group
POST /api/admin-quick-create    # 文章表单内联新建 Coser / 作品 / 角色
GET  /api/admin-options/cosers?q=          # Coser 远程检索
GET  /api/admin-options/characters?workId=&q=  # 角色级联 / 跨作品检索
GET  /uploads/[...path]         # 读取 uploads/ 下的上传文件（路径穿越防护 + 一年强缓存）
```

---

## 页面宽度与布局稳定性

- **宽度只有一处定义**：`src/lib/layout.ts` 的 `pageContainer()`（`1728 / 1840 / 880` 三档）。所有视图都用它，不再各自写 `max-w-[1500px]`、`max-w-6xl`。后台内容区固定 `max-w-[1600px]`。
  > 常规页从 1440px 放宽到 1728px、图文页到 1840px：外层 `<main>` 已有 `p-4 / md:p-8` 内边距与 244px 侧边栏，旧的 1440px 上限在 1920 屏上会白白空出两侧各约 112px、2K 屏接近 400px。
- **字体单文件**：`Geist-Variable.woff2` / `GeistMono-Variable.woff2` 覆盖 100–900 全部字重，`BaseLayout` 里 `rel=preload` 提前请求。此前 4 个静态字重分批加载，会让粗体文字二次重排。
- **滚动条补偿**：`html { scrollbar-gutter: stable }`，打开弹窗 / 抽屉锁定滚动时页面不再横向抖动。
- **图像占位**：列表与灯箱图片都在 `aspect-3/4` 容器内绝对定位，异步加载不会撑开布局。
- **信息密度**：列表网格最多 6 列（`grid-cols-2 → sm:3 → md:4 → lg:5 → xl:6`），卡片内边距收到 `px-2.5`、标题 `13px`、角标 `11px`，与 1728px 容器匹配。
- **每页条数**：`lib/constants.ts` 的 `PAGE_SIZE = 24`，必须同时是 6（桌面）与 2（手机）的整数倍——24 = 6×4 = 2×12，满页不会缺格。所有列表页统一引用这个常量，不再各写 `const PAGE_SIZE = 20`（20 在 6 列下会余 2 格空挡）。
- **图片查看器**：用 [Viewer.js](https://github.com/fengyuanchen/viewerjs)（`viewerjs`）替代手写 `<dialog>` 灯箱——手势缩放、旋转翻转、键盘、工具栏都是现成的；首屏只渲染 12 张，`viewer.update()` 追加后续批次。
- **下拉菜单定位**：`ui/DropdownMenu.astro` 用 `position: fixed` + 脚本测量触发器，底部空间不足自动上翻、左右夹在视口内（此前 `absolute top-full` 会让挂在侧边栏底部的用户菜单掉出屏幕）。
- **Toast 不参与文档流**：`#toaster` 固定定位在右下角，服务端就带上定位类，避免提示在页面底部插入元素把内容顶开。

## Toast 与按钮

- `src/scripts/interactions.ts` 暴露 `window.toast(message, kind)`：固定定位、最多 3 条、相同文案 1.2s 去重、错误用 `role=alert`。
- 异步表单提交时按钮保留原始 `innerHTML`（图标不会丢），并加 `aria-busy`。
- 全站按钮统一走 `src/components/ui/Button.astro`：`variant`（含 `unstyled`）、`size`（含 `raw`，用于缩略图 / 灯箱）、`href` 自动渲染为 `<a>`、`loading` 自动转圈并禁用、`block` 占满宽度。

## NSFW 与搜索引擎收录

目标：**成人内容不进索引，整站保持 general 评级**。

| 手段 | 位置 |
| :-- | :-- |
| `isNsfw` 文章 `noindex, nofollow, noarchive, noimageindex` | `ArticleView` 的 `ctx.seo({ noIndex: Boolean(article.isNsfw) })` |
| NSFW 专区 / 下载页 / 后台 / 账号页响应头 `X-Robots-Tag` | `middleware.ts` 的 `NO_INDEX_PREFIXES`（重定向响应同样生效） |
| 显式内容使用 `rating: adult`，公开普通页面沿用常规索引策略 | `BaseLayout` |
| 抓取规则（含 Googlebot-Image / Baiduspider） | `public/robots.txt` |

NSFW 页面排除出 Sitemap，页面带 `noindex`。正式站点使用 Bing Webmaster Tools 的 URL 检查核对索引状态和实际响应。

### IndexNow

将 `PUBLIC_SITE_URL` 设为公开站点地址。在后台「系统设置 → SEO 设置」填写 IndexNow 验证密钥并开启提交。可用 `node -p "require('node:crypto').randomUUID()"` 生成密钥。保存后，站点会在根路径 `/<密钥>.txt` 自动提供 UTF-8 验证文件。

后台或采集工具发布、更新图集后，站点等待封面和全部图集图片审核完成，再核对最新文章及 Coser 标记。仅公开、无访问限制且未标为 NSFW 的图集会提交中英文详情页 URL。审核未完成、失败、未配置且没有匹配审核记录，或图片在审核期间被替换时，均不提交。纯文字文章无需图片审核。删除曾通过完整审核的公开图集时，仍按删除前的状态通知 IndexNow。提交失败会写入服务端日志，发布和编辑仍然生效。启用后的提交从后续图集变更开始。

## 后台：文章内联创建关联数据

发布文章时不必先跳到 Coser / 作品 / 角色管理页：

- Coser / 角色下拉支持输入即远程检索（`/api/admin-options/*`）；可以直接输入站内还没有的名字，
  保存时按名字查重，没有才新建（适合来自 X 等站外来源的 Coser）；
- 三个下拉右侧各有 `＋` 按钮，弹窗里填名称即可创建；弹窗同时支持头像 / 背景 URL（角色另有简介），
  并可点「自动获取资料」：Coser 从 X（官方 API 或 fxtwitter）/ 微博获取（支持主页链接、`@handle` 与名字，不使用搜索引擎），作品与角色走 Bangumi 百科（动画 / 游戏 / 书籍 / 三次元，游戏作品优先）/ AniList 兜底；
  采集入库也会携带这些资料，已有实体只补空字段、不覆盖后台维护的内容；
- 目标 → 数据层路径的映射集中在 `pages/api/admin-quick-create.ts`（`/category`、`/parody`、`/character`）；
- 需要管理员身份，创建成功后自动把新项插入下拉并选中，作品创建后还会自动拉取其角色列表；
- 快速新建角色仍要求先选作品；直接在角色下拉输入新名字时，未选作品则作为独立角色创建。

## 守护与安全

- `middleware.ts` 只凭 `access_token` cookie 是否存在判定登录态（零 API 调用），受保护路由 302 到 `/{locale}/login?redirect=...`；
- 已登录访问 `/login`、`/register` 反向跳回首页；
- 会话过期由 `lib/auth/session.ts` 用 `refresh_token` 自动续期，失败则清 cookie 并置 `auth_expired=1`；
- 后台额外校验角色，非管理员 302 回首页（`lib/admin/guard.ts`）；
- 全站注入安全响应头（`SECURITY_HEADERS`）。

---

## 与源项目的一致性说明

- 组件类名、间距、圆角、排版逐字对齐原 shadcn/ui `cva` 输出，仅把 `cn()` 换成同样的 `clsx + tailwind-merge` 组合；
- Radix Dialog → 原生 `<dialog>` + `showModal()`；Dropdown / Sheet / Tabs / Switch → `data-*` 属性 + 事件委托 / 服务端 `?tab=` 切换；
- Lucide SVG 路径由 `icon-data.ts` 和 `icon-extra.ts` 提供，无额外运行时依赖。
- `react-avatar-editor` → `scripts/image-crop.ts`（Canvas，支持拖拽、滚轮/双指缩放、90° 旋转、圆形预览/方形导出）；
- 网页下载默认启用本地 PoW，无需外部密钥。浏览器 Worker 计算 SHA-256 工作量证明（19 位前导零），服务端一次性核验。挑战有效期 120 秒，每个 IP 每分钟最多领取 20 次。下载验证必须配置 REDIS_URL，所有实例共用同一 Redis 和 REDIS_PREFIX，无需粘性会话。Redis 不可用时返回 503，恢复后自动重连。Redis 用户需有 EVAL、GET、INCR、EXPIRE、SET 和 DEL 权限，反向代理需确保 clientAddress 能区分访客。
