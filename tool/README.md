# 文章处理工具

一条龙处理资源：**采集 → 网盘下载 → 解压（密码试错）→ 清广告 → 展平目录 → 序号重命名 → EXIF 处理 → 打包 `.7z.lz4` → 转 AVIF → 上传图片 → 编写文章 → 上传网盘 → 分享链接 → 发布文章**。

跨平台（Windows / Linux），图形界面基于 **Pyzed**（Rust/Iced 渲染，GPU 绘制 + 虚拟表格），也支持纯命令行运行。

---

## 快速开始

```bash
cd tool
pip install -r requirements.txt

python main.py            # 打开界面
python main.py --check    # 只做环境自检
```

图站采集需要 `websocket-client`（连浏览器的 CDP 通道，纯 Python，很小）。
没有它仍能跑，只是被 Cloudflare 拦住时只能手填 Cookie。
EXIF 读取与「按方向纠正」用 Pillow（已列在 requirements 里）；缺了它程序照常跑，
只是预览图方向纠正与「只清定位」模式失效，日志会说明原因。

界面不依赖 Tk：Pyzed 自带 Rust 引擎，Windows / macOS / Linux 都有预编译轮子，
`pip install pyzed-ui` 即可，不需要系统装 tkinter 或 Qt。命令行模式完全不导入界面库。

### 外部二进制

程序不假设系统里装了 7-Zip，优先用随包分发的版本：

```
tool/bin/7z/windows/7z.exe      tool/bin/7z/linux/7zz
tool/bin/ffpmeg/windows/ffmpeg.exe   tool/bin/ffpmeg/linux/ffmpeg
```

> `ffpmeg` 这个目录名是历史拼写错误，代码两种写法都认（`ffmpeg` / `ffpmeg`）。

查找顺序：**环境变量 → 随包目录 → 系统 PATH**。
想用自己装的版本，设 `SEVENZIP_PATH` / `FFMPEG_PATH` 即可。

必须是 **7-Zip ZS 分支**（`7z i` 里能看到 `zstd` / `lz4` 编解码器）。
官方原版 7-Zip 不支持 zstd，打包会失败。

---

## 界面

**采集页是一张数据表格**：一行 = 一个输入源（图站列表会展开成一套一行），
行的状态、阶段进度、产物说明都在表里，点一行就在右侧检查器里编辑它的
Coser / 作品 / 角色和站点资料。

列序是「先看是什么，再看谁做的，最后看进度结果」：

```
#  标题  coser  作品  角色  来源  进度  状态  说明
```

`标题` 是文章/作品标题（图站解析前显示 `作品 #id` 占位），`来源` 是这条从哪来
（本地路径、分享链接、图站列表），`说明` 在发布成功后带 `· 已发布`。
类型不单列一格——来源一眼能看出来，省下的宽度给标题。

四个页面，左侧栏切换（`Ctrl+1`~`Ctrl+4`）：

| 页面 | 作用 |
| --- | --- |
| 采集 | 队列表格：加来源、编辑行资料、看每行的阶段进度与结果、14 阶段进度条、运行日志 |
| 存储 | 各网盘的授权凭据、上传目录、是否启用，可单独「测试连接」 |
| 设置 | 左侧分 7 段：基本 / 打包 / 清理与整理 / 图片 / 站点 / 图站 / 分享与传输，切一段看一块 |
| 日志 | 完整历史，按等级过滤 / 关键词搜索 / 按来源过滤 / 复制 / 导出 |

采集页的几种顺手操作：

- 输入框回车直接加行；`批量导入` 打开多行文本域，粘一整列链接进来
- 把文件 / 文件夹**拖进窗口**就是加行（自动切成本地类型）
- 表格表头可点排序；选中行按右侧垃圾桶删除
- 日志控制台按来源筛选、按等级开关，`复制` 拿全部文本
- `Ctrl+Enter` 开始处理

> 为什么换成 Pyzed：旧的自绘 Canvas 表格在滚动/拖拽时会整屏重画，行一多就有残影和掉帧。
> Pyzed 用 GPU 绘制，`ui.table` 是虚拟化的（只建视口内的行），几千行滚动和几十行一样快。
> 界面也改成声明式：状态在 App 上，`view()` 只负责画，没有控件引用和延迟回调，
> 换页、换主题都不用重建控件树。

---

## 命令行

服务器上没有图形环境也能跑：

```bash
# 本地目录
python main.py --cli -s /data/资源A -s /data/资源B

# 百度分享链接
python main.py --cli -k baidu_share -s https://pan.baidu.com/s/xxxx -p 提取码

# GalleryEpic 详情页 / coser 页 / 列表页 / 裸 ID
python main.py --cli -k galleryepic -s https://galleryepic.xyz/zh/cosplay/11123
python main.py --cli -k galleryepic -s https://galleryepic.xyz/zh/coser/20/1 \
    --max-pages 1 --max-items 2

# 不填任何 ID：直接采网站最新列表（-s auto 也可以）
python main.py --cli -k galleryepic

# 从最大页数开始补全站（最旧 → 最新，最新一套最后发布）
python main.py --cli -k galleryepic --galleryepic-order oldest --max-pages 0

# 无人值守：只下载 CDN 预览图（1200×800 AVIF，免人机验证）
python main.py --cli -k galleryepic -s 11123 --galleryepic-mode cdn

# 常用参数
--work-dir DIR        覆盖工作目录
--output-dir DIR      覆盖成品目录
--pack-password PWD   本次打包密码
--save                成功后把参数写回配置
--verbose             输出更详细的进度

# 图站采集专用
--galleryepic-base URL --galleryepic-locale zh
--galleryepic-mode auto|link|cdn
--galleryepic-order reverse|oldest|forward
--galleryepic-links FILE
--max-pages N --max-items N
--terabox-cookie COOKIE
--no-link-cache --no-skip-downloaded
# 所有来源统一覆盖站点资料（可选）
--coser NAME --work NAME --character NAME
--coser-avatar URL --coser-background URL --coser-description TEXT
--character-description TEXT --character-avatar URL --character-background URL
```

退出码：`0` 全部成功，`1` 有失败，`2` 界面依赖缺失。

---

## 处理流程

| # | 阶段 | 说明 |
| --- | --- | --- |
| 1 | 采集 | 本地路径直接收；百度分享链接走「转存 → 下载」；GalleryEpic 链接走「解析 → 人工验证 → TeraBox 下载」 |
| 2 | 网盘下载 | 分享场景已在此落地，本地场景为占位 |
| 3 | 解压 | 先试空密码，再按密码本顺序试，命中即停 |
| 4 | 清理广告 | 按关键词删文件/目录（可自定义），只删真正空掉的目录 |
| 5 | 展平 | 多层嵌套压成一层，`视频`/`自拍`/`图片` 这类类别目录保留 |
| 6 | 重命名 | 每个类别内按自然排序重编号 `001.jpg`、`002.jpg`… |
| 7 | EXIF | 读取方向/机型/拍摄时间；按设置清除定位或全部元数据（字节级摘除，不重编码） |
| 8 | 打包 | 内层 `7z + zstd`（可加密、可加密文件名）→ 外层 `lz4` |
| 9 | 转 AVIF | 图片等比缩到长边上限以内压成 avif，输出到 `work/avif/`；按 EXIF 方向纠正并剥离元数据 |
| 10 | 上传图片 | avif 逐张传到站点 `/api/ingest/upload`，按文件名顺序组成图集 |
| 11 | 编写文章 | 从资源名推断 coser / 作品 / 角色，生成标题、摘要、正文、标签 |
| 12 | 上传网盘 | 上传 `.7z.lz4` 到所有启用的网盘 |
| 13 | 分享链接 | 为已上传的文件建永久分享（百度 `period=0`、夸克 `expired_type=4`） |
| 14 | 发布文章 | 把图集与分享链接一起提交，按设置直接发布或存草稿 |

没配置站点时，9~11 与 14 会标成「跳过」（空心点），打包与网盘照常走完。
没启用网盘时 12、13 同样跳过——跳过不算失败。

### 两个需要知道的取舍

**先展平还是先重命名？**
需求里写的是「先重命名再展平」，但照做会撞名——每个子目录都有 `001.jpg`，
展平到同一层就会变成 `001.jpg`、`001(1).jpg`、`001(2).jpg`，序号失去意义。
所以默认**先展平、再在每个类别内重命名**，序号天然连续。
要严格按原顺序执行，在设置页打开「先重命名再展平」。

**密码加在哪一层？**
`lz4` 是纯压缩帧格式，标准里没有加密字段，所以 `.7z.lz4` 的外壳一定是明文。
密码作用在内层 7z 上：不知道密码时，拿到的是「一个能解开、但里面是密码保护 7z」的文件。
勾选「加密文件名」（`-mhe=on`）后，连内层目录结构都看不到。

---

## 图站采集（GalleryEpic）

流水线页把类型切到「GalleryEpic 图站」。**不需要知道任何作品 ID**：

| 输入 | 行为 |
| --- | --- |
| 什么都不填，直接点 `开始处理` | 从网站最新一页开始，按 `最多翻页` / `最多套数` 圈定范围 |
| `/zh/cosplay/<id>` 或裸数字 `<id>` | 只处理这一套 |
| `/coser/<id>[/<page>]` | 从该页开始展开，最多 `最多翻页` 页、`最多套数` 套 |
| `/cosplays[/<page>]` | 同上，处理全站列表 |

`galleryepic.com` 只是域名导航页，实际请求会统一改写到设置页的「站点地址」
（默认 `https://galleryepic.xyz`）。**任意 `galleryepic.*` 域名的链接都能粘**。

### 被 Cloudflare 拦住怎么办

图站开了人机验证时，纯 HTTP 请求会拿到挑战页而不是内容。工具的做法是
**借一个真实浏览器过验证，再把 Cookie 交给采集器**（设置页「图站 → 人机验证」）：

1. 采集请求被拦（403/429/503 或挑战页 HTML）；
2. 自动启动 Chrome / Edge，用独立 profile 开一个**可见**窗口；
3. 程序轮询直到出现 `cf_clearance`——需要点「验证你是人类」时，你点完它自己继续；
4. 把 cookie 和同一个 UA 灌回请求会话，重试原来的请求。

要点：

- 窗口可见是故意的。Turnstile 有时必须人工点一下，后台跑反而永远过不去。
- 本机已经有开着调试端口的浏览器时直接复用，不会再开一个。
- 同一个任务只开一次浏览器（`_cdp_tried`），失败不会每页弹一次。
- 站点没开验证时 8 秒内自行退出，不拖时间。
- 不想开浏览器：设置里关掉「自动用浏览器过验证」，改成手填 `cf_clearance` Cookie，
  或命令行 `--galleryepic-cookie "..."` / `--no-cdp`。

只用于访问你有权访问的公开页面，站点条款与频率限制仍需自行遵守。

### 队列会展开成一套一行

表格里**不会出现「图站最新」这条总来源**，它只是个触发方式，不是作品。
空队列点「开始处理」时表格保持空白，状态栏显示「正在读取图站列表…」；
拿到清单后直接按作品列成一行一套：

- 顶部计数实时显示 `待处理 / 进行中 / 完成 / 失败`，一眼看得出总共几条、跑了几条；
- 每行有自己的状态、阶段进度与说明，说明列在发布成功后带 `· 已发布`；
- 行的「标题」先显示 `作品 #id` 占位，详情页解析完立刻换成真实作品名，
  Coser / 作品 / 角色三列同时填好；「来源」列只写「图站」，不出现汇总行；
- 展开后在某一行手填的资料优先生效，覆盖采集解析的结果；
- 取不到列表时，失败原因写在状态栏和日志里，**不会补一行假的「图站最新」**；
  清单里列了、采集却没产出的那一套会自己标「失败」，不会让整行背锅。

### 采集 / 发布顺序：为什么默认倒序

| 顺序 | 翻页方式 | 结果 |
| --- | --- | --- |
| 倒序（默认） | 第 1 页（最新）往后 | 圈定「最近 N 套」，再按 旧 → 新 处理与发布 |
| 倒序翻页 | 先探末页，从最旧一页往前 | 天然 旧 → 新，`最多套数` 截掉的是最新那几套，适合把全站补齐 |
| 正序 | 第 1 页往后 | 完全按网站顺序（新 → 旧） |

前两种最终都是「旧 → 新」，只是圈定范围的方向相反：要「最近 N 套」用默认，
要从头补全站用「从最大页数开始」。

单项处理是严格串行的，**处理顺序就是发布顺序**；站点列表按 `createdAt` 倒序展示，
而 `createdAt` 只在文章首次创建时决定。所以按旧→新 发布时，最新的一套拿到最新的
`createdAt`、排在列表最前面，不会被先发布的旧作品盖住。

站点入库侧另外三条兜底（`src/lib/ingest/publish.ts`）：

- 判重取 `id` **最大**的那篇，重复采集只更新最近一条，不会去改写最老的文章；
- 已发布的文章不会被重跑降级成草稿；
- 空图集 / 空下载 / 空标签不覆盖已有内容——缺数据不等于要清空。

### EXIF 处理

采集来的图往往带 GPS、机型、软件串，打包后的原图会直接分发给下载者。
第 7 阶段按设置处理（设置页「EXIF 元数据」）：

| 方式 | 效果 |
| --- | --- |
| 全部清除（默认） | 摘掉 JPEG 的 APP1(EXIF)/APP13(IPTC)/COM、PNG 的 eXIf/tEXt、WebP 的 EXIF/XMP |
| 只清除定位 | 重写 EXIF 段，删掉 GPS IFD，机型与拍摄时间保留（需要 Pillow） |
| 原样保留 | 不动文件，只在日志里报告「有几张带定位」 |

清除是**字节级手术，不重新编码**：像素数据、量化表、色度抽样全部原样，
所以原图没有任何画质损失。预览图（AVIF）那一侧独立保证——编码时
`-map_metadata -1` 剥掉全部元数据，并按 EXIF 方向 `transpose` 转正，
手机竖拍不会在站点上横躺。

### 下载页的人机验证

详情页的原生数据（coser、作品、角色、图片数、大小、图片 UUID）直接从
Next.js flight 数据解析，不需要浏览器。但下载链接不是：
它由前端在 **Cloudflare Turnstile** 通过后 `POST /api/downloads` 拿到，
返回 TeraBox / PikPak 分享页。

所以采集这一套时：

1. 工具用**系统默认浏览器**打开该作品的下载页；
2. 你在浏览器里完成人机验证；
3. 点击页面上的 **TeraBox / PikPak** 按钮，把打开后的地址栏链接复制下来；
4. 粘贴回工具的输入框（GUI 弹窗 / CLI 提示），工具校验后自动下载；
5. 同一套作品下次运行默认复用缓存链接，不再要求粘贴。

工具**不会**启动受控浏览器、也不会模拟点击或自动绕过验证——这样不会触发
Cloudflare 对自动化环境的故障判定。粘贴时可以整段分享文案一起粘，
工具会自动提取 `http(s)` 链接和「提取码 / pwd」；GUI 弹窗还会自动读取
剪贴板里已有的网盘链接。

### 无人值守

人机验证本身无法无人值守通过，工具提供两种无人值守方式：

1. **CDN 预览图（推荐用于全自动）**：设置页「下载方式」选
   `只用 CDN 预览图（无人值守）`，或 CLI 加 `--galleryepic-mode cdn`。
   直接从公开 CDN 按详情页的图片 UUID 下载图片，**不需要任何验证**，
   但每张只有 **1200×800 AVIF**（约 50 KB），不是 TeraBox/PikPak 里的原图；
   CDN 不提供原图路径，已确认。
2. **预先填充链接缓存**：在有人的机器上过一次验证（或从别处拿到分享链接），
   把链接写入 `tool/config/state/galleryepic.json` 的 `links`：

   ```json
   {
     "version": 1,
     "links": {
       "11123": {"url": "https://www.terabox.com/s/1xxxx", "platform": "terabox", "saved_at": 1797239000}
     },
     "downloads": {}
   }
   ```

   然后把缓存文件带到无人值守的机器上；运行 `--galleryepic-mode link`
   （或默认 `auto`，有缓存链接时优先用网盘）即可全程不交互。
   缓存里的 `saved_at` 超过「链接有效期」会自动失效，可把有效期调大或
   定期更新；也可以用 `--no-link-cache` 强制重新获取。

   也可以直接用链接文件批量导入（每行「作品 ID + 链接或整段分享文案」，
   空行和 `#` 注释忽略）：

   ```text
   # links.txt
   11123 https://www.terabox.com/s/1xxxx
   11124 TeraBox：https://www.terabox.com/s/1yyyy 提取码: ab12
   ```

   ```bash
   python main.py --cli -k galleryepic -s 11123 -s 11124 \
       --galleryepic-links links.txt --galleryepic-mode link
   ```

`auto` 模式的判定顺序：
1. 有未过期的缓存链接 → 直接用网盘链接；
2. 没有缓存链接 + 当前可交互（GUI，或 CLI 的 stdin 是终端）→ 打开系统浏览器要求粘贴链接；
3. 没有缓存链接 + 无人值守（CLI 的 stdin 不是终端 / 管道）→ 自动退回 CDN 预览图。

### 设置项

| 设置 | 说明 |
| --- | --- |
| 站点地址 | 实际站点主域名 |
| 页面语言 | `zh` / `en`；中文下 coser/角色/作品名优先用中文 |
| 最多翻页 / 最多套数 | 每个 coser/列表输入行的上限；0 = 不限（有硬上限保护） |
| 下载方式 | `auto` / `link`（只用网盘原图）/ `cdn`（只用 1200px 预览图） |
| TeraBox Cookie | 可选；匿名下载被拒绝时，从浏览器复制含 `ndus` 的 Cookie |
| 复用已解析的下载链接 | 同一作品第二次运行不再要求粘贴链接 |
| 跳过已下载的作品 | 本地文件仍在工作目录时不再下载 |

状态文件都在 `tool/config/state/` 下：

```
galleryepic.json          链接缓存 + 已下载清单
```

没有图形界面 / 不想交互时，可以手动把链接写进 `galleryepic.json` 的
`links`（键是作品 ID，值是 `{"url": "...", "platform": "terabox", "saved_at": <时间戳>}`），
后续运行会直接使用。

### 限制

- 下载链接指向 **PikPak** 时暂不自动下载，日志会打印链接，需要手动处理；
- TeraBox 的网页接口是内部接口，可能变更；匿名下载被拒时填 `ndus` Cookie；
- 要网盘原图时，每套作品需要手工完成一次人机验证并粘贴链接（之后走缓存）；
  无人值守请用 `cdn` 模式或预先填好链接缓存；
- CLI 在无桌面服务器上也能用：工具会打印下载页地址，在别的设备打开后把
  链接粘贴回终端即可（`cdn` 模式则完全不需要交互）。

---

## 站点发布

工具通过三个 token 端点跟站点打交道（都属于 CosFan 站点本身）：

| 端点 | 用途 |
| --- | --- |
| `POST /api/ingest/upload` | 表单 `file`，返回 `{ url }` |
| `POST /api/ingest/article` | 提交标题/正文/分类/图集/下载项，返回 `{ id, url, created, entities }` |
| `GET /api/ingest/lookup` | 查询已有 Coser / 作品 / 角色（含头像、背景、简介），供下拉建议与手动填写 |
| `GET /api/ingest/enrich` | 外部资料补全：角色查 Bangumi / AniList，Coser 查 X（官方 API 或镜像）/ 搜索引擎 |

请求头带 `x-ingest-token`，与站点 `configs` 表里 `ingest_token` 的值比对。
**没配置密钥时站点一律拒绝**（fail-closed），避免知道路径的人往站里灌文章。

在设置页填「站点地址」+「入库密钥」，点「测试连接」会真的打一次接口验证。

> 图片最终写本地 `uploads/` 还是上传到多个 S3，由站点后台的「存储设置」决定；
> `/api/ingest/upload` 返回的 `url` 可能是 `/uploads/...` 或 S3 绝对地址，
> 工具原样写进图集即可，不需要额外配置。

### 分类与 coser 是同一张表

站点的 `/cosers/[id]` 查的就是 `categories`，所以工具只产出**一个** coser 名字，
入库时按名字找：找到就复用，找不到才新建。同一份资源重复跑不会在站里堆出
同名分类、重复作品或重复文章——文章的判重键是「标题 + 分类」，命中就是更新。

实测（同一份素材跑两遍）：

```
第 1 遍  publish #40 created=True  entities={'coser': 'reused', 'work': 'reused', 'character': 'created'}
第 2 遍  publish #40 created=False entities={'coser': 'reused', 'work': 'reused', 'character': 'reused'}
```

缺的角色会被补上，已有的一个都不多建。

### 站点资料：查询与手动填写

流水线页的「站点资料（可选）」按输入源生成填写行：

- 「从站点查询」可载入已有的 Coser / 作品 / 角色名称（关键词留空则加载前若干条）；
- 三个名称下拉都可以直接输入。**Coser 可能来自 X 等站外来源**，目录名里没有时手填即可；
- 点「更多资料」可补 Coser 头像/背景/简介，以及角色简介/头像/背景。站点只在实体需要新建、
  或对应字段为空时写入，不会覆盖后台已经维护好的内容；
- 「补全 Coser」：输入名字或粘贴 X 链接，站点会经 X 官方 API（配了 token）或 fxtwitter
  镜像取昵称/头像/背景/简介；只有名字时会先用搜索引擎找 X 账号；
- 「补全角色」：按当前作品名 + 角色名查 Bangumi，失败或没匹配到再用 AniList，
  填回简介与角色大图（同时用作头像和背景）；
- 名称下拉输入即过滤；从站点查询结果里选中已有名称时，会自动带入站点维护的头像/背景/简介；
- 名称留空仍按资源名自动解析；手填的名称优先；
- 换主题会保留输入源、密码、目录和所有手填资料，不会因为重建界面丢失。

### 名字怎么解析

| 资源名 | coser | 作品 | 角色 |
| --- | --- | --- | --- |
| `[画师名] 原神 - 雷电将军 [120P]` | 画师名 | 原神 | 雷电将军 |
| `某Coser - 碧蓝航线 - 企业` | 某Coser | 碧蓝航线 | 企业 |
| `[abc] [Nier Automata] 2B [8K 无修]` | abc | Nier Automata | 2B |
| `【汉化】Fate 系列 合集 [4K]` | （兜底分类） | Fate 系列 | — |

方括号优先当作者，圆括号当角色，`4K`/`120P`/`无修` 这类标记会被剔掉。
解析不准时可以在设置页填「标题模板」，用 `{coser} {work} {character} {raw}` 自己拼。

---

## 网盘凭据

| 网盘 | 需要什么 |
| --- | --- |
| 百度 | 推荐 `cookie`（含 `BDUSS`，个人账号即可上传/下载/分享）；也可填 `access_token` + `app_key` / `app_secret` 走开放平台 xpan |
| OneDrive | `refresh_token` + `client_id` / `client_secret`（+`tenant_id`） |
| SharePoint | 同上，再加 `site_id` |
| 夸克 | 浏览器里复制含 `__puus` 的 Cookie |
| 阿里云盘 | `refresh_token` + `client_id` / `client_secret`（`drive_id` 可留空自动获取） |

百度个人账号推荐用 Cookie：浏览器登录 `pan.baidu.com` → F12 → Application/Storage → Cookies，
复制含 `BDUSS`（最好整段 Cookie 一起复制，可能还带 `STOKEN`）。填进「Cookie」一栏即可
上传、下载、列目录、建分享，不需要百度开放平台的开发者应用；`access_token` 那套仅作为
已有开放平台应用的兼容选项。百度分享链接下载也用同一份 Cookie。

凭据只存在本机 `tool/config/settings.json`，不上传、不联网同步。
填完点「测试连接」验证，成功会显示 `✓ 凭据可用`。

---

## 配置与日志

```
tool/config/settings.json         全局设置（含凭据，注意不要提交到仓库）
tool/config/logs/tool.log         运行日志，5 MB 轮转，保留 3 份
tool/work/                        下载与解压临时区
tool/output/                      成品 .7z.lz4
```

`tool/work` 和 `tool/output` 可以在设置页改到别的盘（大文件建议放数据盘）。

---

## 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `✗ 未找到 7z` | 把 7z 放到 `tool/bin/7z/<platform>/`，或设 `SEVENZIP_PATH` |
| 打包报 `不支持的方法` | 用的不是 7-Zip ZS 分支，官方原版没有 zstd |
| 解压全部密码失败 | 密码本（设置页）里补上正确密码，或确认包是否损坏 |
| 「命令失败（退出码 255）」 | 完整 \7z 输出在日志页，多半是密码或文件被占用 |
| 界面打不开、报 `No module named pyzed` | `pip install pyzed-ui`；显卡驱动过旧时 Pyzed 会自动退回 CPU 渲染，日志里会打印渲染器 |
| 上传 403 / 鉴权失败 | token 过期，重新取一次填进去；夸克的 Cookie 有效期很短 |
| `站点密钥无效` | 站点 `configs` 表里补一行 `ingest_token`，值填进设置页 |
| `图片上传失败` | 站点单文件上限 20MB；确认 avif 已生成、uploads 目录可写 |
| 创建分享失败 | 阿里云盘未实现分享；百度/夸克需要带分享权限的 token |
| 图站没有弹出链接输入框 | GUI 里应弹出「图站下载链接」窗口；CLI 会停在提示行等输入；都不可用时看日志里的下载页地址，手动完成验证 |
| 无人值守直接下了预览图 | `auto` 模式在非终端（cron/管道）下没有缓存链接时会退回 CDN 预览图；要原图请预填链接缓存/`--galleryepic-links`，或把模式设为 `link` |
| 粘贴后提示没识别到链接 | 粘贴的是 TeraBox / PikPak 打开后的地址栏链接（`http(s)://...`），不是下载页本身的 `/download/cosplay/...` |
| TeraBox 要求登录 / 直链 403 | 浏览器里打开 terabox.com，复制含 `ndus` 的 Cookie 填进设置页 |
| 图站链接是 PikPak | 暂不支持自动下载，日志会打印链接，需要手动处理 |
| 表格滚不动 / 行状态不刷新 | 事件是攒批回来的（约 60ms 一批），高频日志下属于正常合并；只有真的卡住才看日志页 |

出问题先看 `日志` 页——流水线每步的 7z 完整输出都会记进历史，
点「导出到文件」可以把整段发给别人排查。

---

## 代码结构

```
tool/
├── main.py                 入口（GUI / --check / --cli）
├── app/
│   ├── core/               跨平台基础设施
│   │   ├── binaries.py     外部程序查找（环境变量 → 随包 → PATH）
│   │   ├── config.py       配置模型与原子写入
│   │   ├── events.py       事件总线（pipeline 不依赖 UI）
│   │   ├── logging_setup.py 文件日志 + 事件总线双写
│   │   ├── natsort.py      自然排序、文件名清洗
│   │   └── process.py      子进程封装（逐字节读 \r 进度、可取消）
│   ├── pipeline/           各阶段，互相独立、可单独调用
│   │   ├── collector.py    采集器
│   │   ├── galleryepic.py  图站原生数据解析 + 展开 + 链接缓存
│   │   ├── cdp.py          用真实浏览器过 Cloudflare 验证（CDP）
│   │   ├── sevenzip.py     解压 / 密码试错 / zstd + lz4 压缩
│   │   ├── cleaner.py      广告清理、文件名规范化
│   │   ├── flatten.py      展平与序号重命名
│   │   ├── packer.py       双段打包
│   │   ├── exif.py         EXIF 读取 / 定位清除 / 方向纠正（字节级手术）
│   │   ├── avif.py         图片转 avif（ffmpeg 并发编码）
│   │   └── runner.py       编排（唯一知道全部阶段顺序的地方）
│   ├── netdisk/            网盘适配器，统一 StorageAdapter 接口（含 create_share）
│   │   ├── terabox.py      TeraBox 分享链接下载（图站原图来源）
│   ├── site/               站点交互
│   │   ├── client.py       上传图片 / 提交文章（token 认证）
│   │   └── article.py      从资源名推断 coser / 作品 / 角色
│   └── ui/                 Pyzed 界面（声明式：状态 → view() → 控件）
│       ├── app.py          CollectionApp：状态、任务调度、事件应用
│       ├── model.py        采集表格的行模型、状态色、字段定义
│       ├── bridge.py       后台线程事件 → UI 线程的攒批通道
│       └── views/          采集 / 存储 / 设置 / 日志 四页 + 两个弹窗
└── bin/                    随包的 7z 与 ffmpeg
```

加一个新网盘：在 `netdisk/` 里实现 `StorageAdapter` 子类并用 `@registry.register` 注册，
再到 `ui/views/storage.py` 的 `CREDENTIAL_LABELS` 补一段中文标签，界面会自动多出一张卡片。
想让它也能建分享，实现 `create_share()` 即可（默认会抛「不支持」并被降级处理）。

站点侧与之对接的端点在这个仓库里：

```
src/pages/api/ingest/upload.ts    token 认证的图片上传
src/pages/api/ingest/article.ts   token 认证的文章入库
src/pages/api/ingest/lookup.ts    token 认证的 Coser / 作品 / 角色查询
src/lib/ingest/auth.ts            密钥读取与常量时间比对（fail-closed）
src/lib/ingest/publish.ts         文章幂等写入（实体复用见 lib/db/entities.ts）
src/lib/db/entities.ts            分类/作品/角色的 find-or-create，后台与入库共用
```
