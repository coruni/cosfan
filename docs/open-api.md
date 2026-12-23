# 对外查询接口（Open API）

给外部采集器 / 同步工具读取站内数据的只读接口。所有接口均返回 JSON，需要 API Key 鉴权。

- Base URL：`/api/open/v1`（跟随站点域名，如 `https://example.com/api/open/v1`）
- 只读：全部为 `GET`
- 仅暴露已发布内容：文章只返回 `status=PUBLISHED`，Coser 只返回 `status=ENABLED`
- 不过滤 NSFW：接口按密钥鉴权，默认返回全部已发布内容，可用 `nsfw` 参数筛选
- 与页面不同：不替换烘焙模糊图、不隐藏下载地址，返回数据库中的原始信息
- 所有计数（`articleCount` 等）只统计**已发布**文章

## 鉴权

密钥存放在站点配置 `configs` 表：

| 配置键 | 说明 |
| :-- | :-- |
| `open_api_token` | 对外查询接口专用密钥（推荐） |
| `ingest_token` | 采集工具密钥；`open_api_token` 留空时回退使用它 |

在后台「系统设置 → 安全」可直接填写 `open_api_token`（默认项已内置，密码框遮蔽显示），填写后立即生效。
**两条都未配置时一律拒绝请求（fail-closed）**，不会裸奔。

支持三种请求头，任选其一：

```http
Authorization: Bearer <key>
```

```http
X-API-Key: <key>
```

```http
X-Ingest-Token: <key>
```

未携带或密钥错误返回 `401`：

```json
{ "ok": false, "error": "unauthorized", "message": "缺少或无效的 API Key（使用 Authorization: Bearer <key> 或 X-API-Key 请求头）" }
```

响应统一带 `Cache-Control: no-store` 与 `X-Robots-Tag: noindex, nofollow, noarchive, noimageindex`。

## 通用约定

列表响应：

```json
{
  "ok": true,
  "data": [],
  "meta": { "total": 120, "page": 1, "limit": 24, "totalPages": 5 }
}
```

详情响应：

```json
{ "ok": true, "data": { } }
```

错误响应：

```json
{ "ok": false, "error": "invalid_param", "message": "..." }
```

| HTTP 状态 | `error` | 含义 |
| :-- | :-- | :-- |
| 400 | `invalid_id` / `invalid_param` | id 或查询参数非法 |
| 401 | `unauthorized` | 缺少或无效的 API Key |
| 404 | `not_found` | 资源不存在（或文章未发布 / Coser 未启用） |
| 503 | `db_unavailable` | 数据库不可用 |

分页参数统一为 `page`（默认 1）、`limit`（默认 24，最大 100）。

## 端点总览

| 方法 | 路径 | 说明 |
| :-- | :-- | :-- |
| GET | `/api/open/v1` | 接口索引与版本 |
| GET | `/api/open/v1/cosers` | Coser 列表 |
| GET | `/api/open/v1/cosers/{id}` | Coser 详情（含关联作品与角色） |
| GET | `/api/open/v1/works` | 作品列表 |
| GET | `/api/open/v1/works/{id}` | 作品详情（含角色与关联 Coser） |
| GET | `/api/open/v1/characters` | 角色列表 |
| GET | `/api/open/v1/characters/{id}` | 角色详情（含作品与关联 Coser） |
| GET | `/api/open/v1/articles` | 文章列表（每项字段与详情一致） |
| GET | `/api/open/v1/articles/{id}` | 文章详情（全部字段） |

## Coser（`categories` 表）

### 列表 `GET /api/open/v1/cosers`

| 参数 | 说明 |
| :-- | :-- |
| `q` | 名称关键词（忽略大小写模糊匹配） |
| `page` / `limit` | 分页 |
| `sortBy` | `sort`（默认）/ `id` / `name` / `createdAt` / `updatedAt` / `articleCount` |
| `sortOrder` | `asc`（默认）/ `desc` |

字段：

```json
{
  "id": 1,
  "name": "示例 Coser",
  "slug": null,
  "description": "简介",
  "avatar": "/uploads/...",
  "cover": "/uploads/...",
  "background": null,
  "sort": 0,
  "status": "ENABLED",
  "articleCount": 12,
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-02T00:00:00.000Z"
}
```

### 详情 `GET /api/open/v1/cosers/{id}`

在上述字段基础上追加：

- `works`: `[{ id, name }]` —— 该 Coser 已发布文章关联的作品（去重）
- `characters`: `[{ id, name, workId, workName }]` —— 关联角色（去重）

## 作品（`works` 表）

### 列表 `GET /api/open/v1/works`

| 参数 | 说明 |
| :-- | :-- |
| `q` | 作品名或别名，支持多个关键词 |
| `page` / `limit` | 分页 |
| `sortBy` | `sort`（默认）/ `id` / `name` / `createdAt` / `updatedAt` / `articleCount` / `characterCount` |
| `sortOrder` | `asc`（默认）/ `desc` |

字段：

```json
{
  "id": 1,
  "name": "示例作品",
  "description": null,
  "cover": null,
  "avatar": null,
  "background": null,
  "sort": 0,
  "status": "ENABLED",
  "articleCount": 8,
  "characterCount": 3,
  "characters": [{ "id": 1, "name": "示例角色", "avatar": null }],
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-02T00:00:00.000Z"
}
```

### 详情 `GET /api/open/v1/works/{id}`

- `characters`: 完整角色字段（含 `description`、`background`、`workId`、`articleCount`、`createdAt`）
- `cosers`: `[{ id, name, avatar, cover, articleCount }]` —— 该作品下已发布文章关联的 Coser（`articleCount` 为在本作品下的已发布文章数，按数量倒序）

## 角色（`characters` 表）

### 列表 `GET /api/open/v1/characters`

| 参数 | 说明 |
| :-- | :-- |
| `q` | 角色名或别名，可加作品名或作品别名，如 `BA 白子` |
| `workId` | 限定作品 id |
| `page` / `limit` | 分页 |
| `sortBy` | `sort`（默认）/ `id` / `name` / `createdAt` / `articleCount` |
| `sortOrder` | `asc`（默认）/ `desc` |

字段：

```json
{
  "id": 1,
  "name": "示例角色",
  "description": "角色简介",
  "avatar": null,
  "background": null,
  "sort": 0,
  "workId": 1,
  "work": { "id": 1, "name": "示例作品" },
  "articleCount": 5,
  "createdAt": "2026-01-01T00:00:00.000Z"
}
```

### 详情 `GET /api/open/v1/characters/{id}`

追加 `cosers`: `[{ id, name, avatar, cover, articleCount }]`（该角色下已发布文章关联的 Coser）。

## 文章（`articles` 表）

### 列表 `GET /api/open/v1/articles`

| 参数 | 说明 |
| :-- | :-- |
| `q` | 搜索标题、简介、Coser、作品、角色、别名和标签。空格或下划线分隔的关键词可分别命中不同字段，最多拆分 8 个词 |
| `title` | 仅按标题匹配。与 `q` 同时传入时优先使用 `title` |
| `coserId` | 按 Coser 筛选 |
| `workId` | 按作品筛选 |
| `characterId` | 按角色筛选 |
| `type` | 文章类型（如 `mixed`） |
| `tag` | 标签名（忽略大小写精确匹配） |
| `nsfw` | `all`（默认）/ `0` 仅 SFW / `1` 仅 NSFW；也接受 `true/false`、`yes/no` |
| `updatedAfter` | 仅返回该时间之后更新过的文章（ISO 8601），用于增量同步 |
| `page` / `limit` | 分页 |
| `sortBy` | `createdAt`（默认）/ `updatedAt` / `id` / `views` / `likes` / `favoriteCount` |
| `sortOrder` | `desc`（默认）/ `asc` |

列表每一项与详情字段完全一致：

```json
{
  "id": 1,
  "title": "标题",
  "summary": "摘要",
  "content": "HTML 正文",
  "cover": "/uploads/cover.jpg",
  "sort": 0,
  "status": "PUBLISHED",
  "type": "mixed",
  "isNsfw": false,
  "requireLogin": false,
  "requireFollow": false,
  "requirePayment": false,
  "requireMembership": false,
  "listRequireLogin": false,
  "viewPrice": 0,
  "views": 100,
  "likes": 5,
  "favoriteCount": 2,
  "commentCount": 1,
  "imageCount": 2,
  "downloadCount": 1,
  "authorId": 1,
  "coserId": 1,
  "workId": 1,
  "characterId": 1,
  "author": { "id": 1, "username": "demo", "nickname": "演示", "avatar": null },
  "coser": { "id": 1, "name": "示例 Coser", "slug": null, "description": null, "avatar": null, "cover": null, "background": null },
  "work": { "id": 1, "name": "示例作品" },
  "character": { "id": 1, "name": "示例角色" },
  "images": ["/uploads/1.jpg", "/uploads/2.jpg"],
  "imageItems": [{ "id": 1, "url": "/uploads/1.jpg", "width": 1200, "height": 1600, "sort": 0 }],
  "downloads": [{ "id": 1, "type": "baidu", "url": "https://...", "password": null, "extractionCode": "abcd" }],
  "tags": ["标签1", "标签2"],
  "createdAt": "2026-01-01T00:00:00.000Z",
  "updatedAt": "2026-01-02T00:00:00.000Z"
}
```

说明：

- `images` 为按 `sort` 排序的图片 URL 列表；`imageItems` 额外带 `id / width / height / sort`
- `downloads` 为按 `id` 排序的网盘资源，包含地址、提取码、访问密码
- `author` 只包含公开的账号展示字段（`id / username / nickname / avatar`），不含邮箱、手机号等隐私信息
- 列表与详情均含 `content`，`limit` 建议不超过 50 以控制响应体积

### 详情 `GET /api/open/v1/articles/{id}`

返回单篇文章（结构同上）。文章不存在或 `status !== PUBLISHED` 返回 `404`。

## 调用示例

```bash
# 列出全部已发布的 NSFW 文章，按更新时间增量同步
curl -s "https://example.com/api/open/v1/articles?nsfw=1&limit=50&sortBy=updatedAt&sortOrder=asc&updatedAfter=2026-01-01T00:00:00Z" \
  -H "Authorization: Bearer YOUR_API_KEY"

# 查询某 Coser 名下的文章
curl -s "https://example.com/api/open/v1/articles?coserId=1&page=1&limit=24" \
  -H "X-API-Key: YOUR_API_KEY"

# 作品详情（含角色与 Coser）
curl -s "https://example.com/api/open/v1/works/1" \
  -H "Authorization: Bearer YOUR_API_KEY"
```
