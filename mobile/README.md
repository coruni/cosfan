# Cosfan Mobile

默认连接 `https://www.foode.cc`，无需启动本地后台。收藏按站点独立保存。

如需测试本地后台，在项目根目录运行 `npx astro dev --background --host 127.0.0.1`，使用 `adb reverse tcp:4321 tcp:4321` 并在 mobile/.env.local 中设置 `EXPO_PUBLIC_API_URL=http://127.0.0.1:4321`，重新构建 APK。此变量公开，不能放入密钥。

匿名图集接口 `GET /api/mobile/gallery?page=1&sort=hot&q=关键词` 每页最多 24 条，省略 sort 时按最新排序。详情使用 `?id=文章编号`。仅展示公开图集。收藏只保存在本机。

测试时用包含站内图片的大图集连续滑动、双击放大、双指缩放、拖动、跳转缩略图并返回首页。检查弱网下预览图切换、图片重试、收藏持久化和内存回落。外链图使用来源站的图片尺寸。
