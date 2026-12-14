# 文章处理工具

一条龙处理资源：**采集 → 网盘下载 → 解压（密码试错）→ 清广告 → 展平目录 → 序号重命名 → 打包 `.7z.lz4` → 转 AVIF → 上传图片 → 编写文章 → 上传网盘 → 分享链接 → 发布文章**。

跨平台（Windows / Linux），图形界面基于 CustomTkinter 的无边框窗口，也支持纯命令行运行。

---

## 快速开始

```bash
cd tool
pip install -r requirements.txt

python main.py            # 打开界面
python main.py --check    # 只做环境自检
```

Linux 上如果报 `No module named tkinter`，装系统包即可：

```bash
sudo apt install python3-tk     # Debian / Ubuntu
sudo dnf install python3-tkinter # Fedora
```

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

四个页面，侧边栏切换（`Ctrl+1`~`Ctrl+4`）：

| 页面 | 作用 |
| --- | --- |
| 流水线 | 填输入源、输出目录、打包密码，看 13 个阶段的实时状态与日志 |
| 存储 | 各网盘的授权凭据、上传目录、是否启用，可单独「测试连接」 |
| 设置 | 压缩参数、解压密码本、广告规则、展平规则、AVIF、站点、分享、传输 |
| 日志 | 完整历史，按等级过滤 / 关键词搜索 / 导出 |

界面是自绘标题栏的无边框窗口：按住标题栏拖动、双击最大化、四边八角可缩放。
浅色/深色主题在左下角切换。

> 设置页与存储页的卡片是**分帧构建**的：点进去立刻有画面，卡片逐张补上。
> CustomTkinter 每个控件都要建画布，十几张卡片一次建完会卡两秒多。

---

## 命令行

服务器上没有图形环境也能跑：

```bash
# 本地目录
python main.py --cli -s /data/资源A -s /data/资源B

# 百度分享链接
python main.py --cli -k baidu_share -s https://pan.baidu.com/s/xxxx -p 提取码

# 常用参数
--work-dir DIR        覆盖工作目录
--output-dir DIR      覆盖成品目录
--pack-password PWD   本次打包密码
--save                成功后把参数写回配置
--verbose             输出更详细的进度
```

退出码：`0` 全部成功，`1` 有失败，`2` 界面依赖缺失。

---

## 处理流程

| # | 阶段 | 说明 |
| --- | --- | --- |
| 1 | 采集 | 本地路径直接收；百度分享链接走「转存 → 下载」 |
| 2 | 网盘下载 | 分享场景已在此落地，本地场景为占位 |
| 3 | 解压 | 先试空密码，再按密码本顺序试，命中即停 |
| 4 | 清理广告 | 按关键词删文件/目录（可自定义），只删真正空掉的目录 |
| 5 | 展平 | 多层嵌套压成一层，`视频`/`自拍`/`图片` 这类类别目录保留 |
| 6 | 重命名 | 每个类别内按自然排序重编号 `001.jpg`、`002.jpg`… |
| 7 | 打包 | 内层 `7z + zstd`（可加密、可加密文件名）→ 外层 `lz4` |
| 8 | 转 AVIF | 图片等比缩到长边上限以内压成 avif，输出到 `work/avif/`，原图不动 |
| 9 | 上传图片 | avif 逐张传到站点 `/api/ingest/upload`，按文件名顺序组成图集 |
| 10 | 编写文章 | 从资源名推断 coser / 作品 / 角色，生成标题、摘要、正文、标签 |
| 11 | 上传网盘 | 上传 `.7z.lz4` 到所有启用的网盘 |
| 12 | 分享链接 | 为已上传的文件建永久分享（百度 `period=0`、夸克 `expired_type=4`） |
| 13 | 发布文章 | 把图集与分享链接一起提交，按设置直接发布或存草稿 |

没配置站点时，8~10 与 13 会标成「跳过」（空心点），打包与网盘照常走完。
没启用网盘时 11、12 同样跳过——跳过不算失败。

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
- 名称留空仍按资源名自动解析；手填的名称优先。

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
| 百度 | `access_token`（+`refresh_token` 自动续期）；分享链接下载另需含 `BDUSS` 的 Cookie |
| OneDrive | `refresh_token` + `client_id` / `client_secret`（+`tenant_id`） |
| SharePoint | 同上，再加 `site_id` |
| 夸克 | 浏览器里复制含 `__puus` 的 Cookie |
| 阿里云盘 | `refresh_token` + `client_id` / `client_secret`（`drive_id` 可留空自动获取） |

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
| 界面打不开、报 tkinter | 装系统包 `python3-tk` |
| 上传 403 / 鉴权失败 | token 过期，重新取一次填进去；夸克的 Cookie 有效期很短 |
| `站点密钥无效` | 站点 `configs` 表里补一行 `ingest_token`，值填进设置页 |
| `图片上传失败` | 站点单文件上限 20MB；确认 avif 已生成、uploads 目录可写 |
| 创建分享失败 | 阿里云盘未实现分享；百度/夸克需要带分享权限的 token |
| 切页卡一下 | 设置/存储页是分帧构建，卡片逐张出现属正常；已建好的不再重建 |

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
│   │   ├── sevenzip.py     解压 / 密码试错 / zstd + lz4 压缩
│   │   ├── cleaner.py      广告清理、文件名规范化
│   │   ├── flatten.py      展平与序号重命名
│   │   ├── packer.py       双段打包
│   │   ├── avif.py         图片转 avif（ffmpeg 并发编码）
│   │   └── runner.py       编排（唯一知道全部阶段顺序的地方）
│   ├── netdisk/            网盘适配器，统一 StorageAdapter 接口（含 create_share）
│   ├── site/               站点交互
│   │   ├── client.py       上传图片 / 提交文章（token 认证）
│   │   └── article.py      从资源名推断 coser / 作品 / 角色
│   └── ui/                 CustomTkinter 界面
│       ├── theme.py        配色 / 字体 / 尺寸
│       ├── widgets.py      可复用组件
│       ├── window.py       无边框窗口外壳
│       ├── pages/          四个页面
│       └── app.py          controller：导航、事件桥、任务调度
└── bin/                    随包的 7z 与 ffmpeg
```

加一个新网盘：在 `netdisk/` 里实现 `StorageAdapter` 子类并用 `@registry.register` 注册，
再到 `ui/pages/storage_page.py` 的 `CREDENTIAL_LABELS` 补一段中文标签，界面会自动多出一张卡片。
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
