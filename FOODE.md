# Foode 部署与运维

仓库仍为 cosfan。保留原有安装包标识、深链、数据库名和缓存命名空间。Web、App 和邮件使用 Foode。已有自定义站名可在后台修改。

## 升级

在源码目录安装依赖，并配置 .env 的 DATABASE_URL。先停止旧版写入，确保数据库账户可建表、创建 schema 和触发器。

- 全新空库执行 `npm run db:push` 即可建齐全部表：关注、收藏偏好、已读、指标、设备、待发队列、审核、授权、徽章等模型已直接写入 `prisma/schema.prisma`，位于 `public` schema，不再单独使用 `foode` schema。`npm run db:foode` 仅用于旧库兼容脚本，新库无需执行。
- 已有站点先执行 `npm run backup`，将备份复制到受控的异地存储。设置 PG_BIN 指向 PostgreSQL 工具目录，或把 pg_dump、pg_restore 放入 PATH。在本地恢复演练后执行 `npm run db:foode`。旧库含 articles.category_id 时使用 `npm run db:foode -- --legacy`，程序在事务内改名并逐篇比对原有关联。不要在旧库直接执行 db:push。
- 执行 `npm run check`、`npm test`、`npm run build:check`，再更新服务。全部表结构由 `prisma/schema.prisma` 统一维护并由 db push 创建；db push 无法表达的关注更新通知触发器与旧站名迁移由应用首个请求自动补齐（`src/lib/foode-schema.ts`，幂等，无需手工执行 SQL）。回退应用时保留新增表和备份，旧客户端若依赖 category_id 需用升级前备份在隔离库恢复。
- 升级后若出现 `relation "reads"` 或 `relation "foode.xxx" does not exist`：说明服务实际连接的数据库还没执行 db push。`prisma db push` 只同步传入的 `DATABASE_URL`，请用服务真实连接串执行 `npx prisma db push --url "$DATABASE_URL"`（或在服务目录写入同一 `.env` 后 `npm run db:push`），再部署新构建并重启；重启后首个请求会自动安装通知触发器。db push 幂等，可重复执行。曾执行过旧 `foode.sql` 的库，其 `foode` schema 下旧表不再使用；如需保留其中的历史数据，请在切换前手工迁入 `public` 对应表。
- 可选的 PUBLIC_THUMB_CDN 为构建时 HTTPS 域名，如 `https://images.example.org`。反代 /api/thumb 并将 src、w、format 纳入缓存键。只为无附加查询参数的站内上传启用 CDN。文章卡片支持 AVIF 和 WebP。撤稿时同步清理边缘缓存。已下载的本地副本无法远程收回。
- 多实例共用 REDIS_URL。Prisma 查询超过 500 ms 时输出耗时和驱动，不打印参数。后台审核记录位于 audit，授权来源在 rights。下架保留草稿和授权记录。

## 备份与清理

`npm run backup` 默认写入用户目录 FoodeBackups，可用 FOODE_BACKUP_DIR 改到非公开位置。包含整个数据库和本地 uploads，排除派生缓存。对象存储需另做版本和备份。数据库单独备份可加 `-- --database-only`。备份含账户和配置，限制目录访问并加密异地副本，自行设置留存周期。

`node --import ./scripts/ts-loader.mjs scripts/foode-verify.mjs "备份目录/database.dump"` 仅连接本机 PostgreSQL，在临时库恢复、查询文章并演练迁移，最后移除临时库。只对可信备份使用，需要创建数据库权限。

`npm run maintenance -- --verify` 执行一次备份、恢复验证和孤儿扫描。由系统调度每天执行一次，或加 `--watch` 常驻每隔 24 小时执行。默认不清理。加 `--prune` 后仅在同一批孤儿快照稳定至少七天后尝试清理，写入前用可串行化事务复核引用。监控退出码与 failed 记录。避免多个实例同时调度。

手工扫描使用 `npm run ops -- orphans`。核对清单后可在媒体后台确认，或执行 `npm run ops -- orphans --apply 快照值`。只处理已登记的媒体。共享图片、派生关系、封面和其他引用受保护。先备份，再清理。

## 用户与统计

- 登录后访问 /profile/hub。按 UTC+8 结算。签到 5 分，每连续七天另加 20 分。每天阅读 5 套不同图集可领 3 分，资料奖励 10 分限一次。被邀请人累计签到 3 天后再领取阅读奖励，邀请人首次得 30 分。membership_day_points 默认 100，设为 0 关闭日卡。每个账号每天最多兑换一次。
- 关注发布触发站内消息，尊重系统消息偏好。先收藏文章，再在详情输入文件夹名分组。留空回到未分组。推荐按收藏、点赞和阅读匹配 Coser、作品、角色及标签，已读降权，隐藏项可恢复。
- 统计从启用后积累。Web 有效访问需可见停留、票据和设备校验。App 统计已登录的有效图集请求。两者均有限流与去重，无法保证完全识别自动化。首读留存按账号首次有效阅读后第 1、7、30 天是否再次阅读计算。完读按当日读到末图的账号和图集对计算。会员复购指有两次及以上会员付费的买家占会员买家的比例。搜索只记录通过校验且符合字符限制的词。限流、缩略图和下载请求属于运维数据，可能包含自动化请求，不能当作活跃人数。

## App

在 mobile 安装锁定依赖后重新构建原生包。后台 app_latest_version 使用 x.y.z，app_download_url 使用 HTTPS 下载地址。仅主动缓存公开预览的离线副本受自定义配额管理，Expo Image 本身的临时缓存由系统管理。自动预取默认仅 Wi-Fi，手动缓存可用移动网络。受限图集需联网验证。离线目录可能被系统回收。

推送需要 EAS projectId、Android 或 iOS 推送凭据、真机及用户在设置中主动授权。配置服务端 EXPO_ACCESS_TOKEN 后，调度 `npm run ops -- push --send` 处理最近 24 小时的待发项，每批最多 80 条，使用最近符合条件的设备。服务接受推送不代表设备已送达。未运行任务时站内消息仍可用。
