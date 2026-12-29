# Cosfan Mobile

在项目根目录配置 PostgreSQL 并运行 `npx astro dev --background`。在 mobile 目录运行 `npm ci` 和 `npx expo start`。

Android 模拟器在 mobile/.env.local 中设置 `EXPO_PUBLIC_API_URL=http://10.0.2.2:4321`。真机使用可访问的 HTTPS 站点地址。开发时也可以在可信局域网运行 `npx astro dev --background --host`，默认使用 Metro 主机的 4321 端口。发布前设置正式 HTTPS 地址并重新打包。此变量公开，不能放入密钥。

匿名图集接口 `GET /api/mobile/gallery?page=1&sort=hot&q=关键词` 每页最多 24 条，省略 sort 时按最新排序。详情使用 `?id=文章编号`。仅展示公开图集。收藏只保存在本机。

测试时用包含站内图片的大图集连续滑动、双击放大、双指缩放、拖动、跳转缩略图并返回首页。检查弱网下预览图切换、图片重试、收藏持久化和内存回落。外链图使用来源站的图片尺寸。
