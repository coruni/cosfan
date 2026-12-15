# 文章处理工具

把资源处理成可分发的加密包：**采集 → 下载 → 解压（密码试错）→ 清广告 → 展平目录 → 序号重命名 → EXIF 处理 → 打包 `.7z.lz4`**。

支持四种输入：本地文件 / 目录、百度分享链接、**TeraBox / PikPak 分享链接**、**Telegram 文件链接**（Telethon）。
跨平台（Windows / Linux），图形界面基于 **Pyzed**（Rust/Iced 渲染，GPU 绘制 + 虚拟表格），也支持纯命令行运行。

---

## 快速开始

```bash
cd tool
pip install -r requirements.txt

python main.py            # 打开界面
python main.py --check    # 只做环境自检
```

Telegram 采集需要 `telethon`（手机号 + api_id/api_hash 登录，session 保存在本机）。
EXIF 读取与「按方向纠正」用 Pillow；缺了它程序照常跑，只是这两个功能失效，日志会说明原因。

界面不依赖 Tk：`pip install pyzed-ui` 即可，不需要系统装 tkinter 或 Qt。命令行模式完全不导入界面库。

### 外部二进制

程序不假设系统里装了 7-Zip，优先用随包分发的版本：

```
tool/bin/7z/windows/7z.exe      tool/bin/7z/linux/7zz
tool/bin/ffpmeg/windows/ffmpeg.exe   tool/bin/ffpmeg/linux/ffmpeg
```

> `ffpmeg` 这个目录名是历史拼写错误，代码两种写法都认（`ffmpeg` / `ffpmeg`）。

查找顺序：**环境变量 → 随包目录 → 系统 PATH**。想用自己装的版本，设 `SEVENZIP_PATH` / `FFMPEG_PATH` 即可。
必须是 **7-Zip ZS 分支**（`7z i` 里能看到 `zstd` / `lz4` 编解码器）；官方原版不支持 zstd，打包会失败。

---

## 界面

**采集页是一张数据表格**：一行 = 一个输入源（Telegram 频道链接会展开成「一个文件一行」），
行的状态、阶段进度、产物说明都在表里，点一行就在右侧检查器里编辑它的
Coser / 作品 / 角色（仅作备注，本工具不发布到站点）。

列序是「先看是什么，再看谁做的，最后看进度结果」：

```
#  标题  coser  作品  角色  来源  进度  状态  说明
```

`标题` 是文件名或目录名，`来源` 是这条从哪来（本地路径、分享链接、t.me 链接），
`说明` 是产出的包名或失败原因。类型不单列一格——来源一眼能看出来。

四个页面，左侧栏切换（`Ctrl+1`~`Ctrl+4`）：

| 页面 | 作用 |
| --- | --- |
| 采集 | 队列表格：加来源、编辑行资料、看每行的阶段进度与结果、8 阶段进度条、运行日志 |
| 存储 | 各网盘的授权凭据、上传目录、是否启用（百度分享下载要用到） |
| 设置 | 左侧分 8 段：基本 / 打包 / 清理与整理 / 图片 / 站点 / Telegram / 代理 / 分享与传输 |
| 日志 | 完整历史，按等级过滤 / 关键词搜索 / 按来源过滤 / 复制 / 导出 |

采集页的几种顺手操作：

- 输入框回车直接加行；`批量导入` 打开多行文本域，粘一整列链接进来
- 把文件 / 文件夹**拖进窗口**就是加行（自动切成本地类型）
- 表格表头可点排序；选中行按右侧垃圾桶删除
- 日志控制台按来源筛选、按等级开关，`复制` 拿全部文本
- `Ctrl+Enter` 开始处理

---

## 命令行

```bash
# 本地目录 / 压缩包
python main.py --cli -s /data/资源A -s /data/资源B

# 百度分享链接
python main.py --cli -k baidu_share -s https://pan.baidu.com/s/xxxx -p 提取码

# Telegram 单条消息（下载这条里的文件）
python main.py --cli -k telegram \
    --telegram-api-id 12345678 --telegram-api-hash <hash> --telegram-phone +8613800138000 \
    -s https://t.me/mychannel/123

# Telegram 频道（遍历消息，每个文件算一套）
python main.py --cli -k telegram -s https://t.me/mychannel --telegram-limit 50

# 私有频道：/c/<频道数字ID>/<消息ID>
python main.py --cli -k telegram -s https://t.me/c/1234567890/42

# 常用参数
--work-dir DIR        覆盖工作目录
--output-dir DIR      覆盖成品目录
--pack-password PWD   本次打包密码
--save                成功后把参数写回配置
--verbose             输出更详细的进度

# Telegram 专用
--telegram-api-id ID --telegram-api-hash HASH --telegram-phone PHONE
--telegram-limit N        频道最多翻几条消息（1-500，默认 50）
--no-skip-downloaded      忽略已下载清单，强制重新下载
```

退出码：`0` 全部成功，`1` 有失败，`2` 界面依赖缺失。

命令行首次登录 Telegram 时会提示输入验证码（以及两步验证密码，如果账号开了）；
登录成功后 session 存到 `tool/config/state/telegram`，后续不再要验证码。
嫌每次敲凭据麻烦，可以在界面「设置 → Telegram」里保存一次。

---

## Telegram 采集

### 支持的链接

| 链接 | 含义 |
| --- | --- |
| `https://t.me/<频道>/<消息ID>` | 单条消息，下载这条里的文件 |
| `https://t.me/c/<频道数字ID>/<消息ID>` | 私有频道的单条消息 |
| `https://t.me/<频道>` | 频道批量，遍历消息里的每个文件各算一套 |
| `https://t.me/c/<频道数字ID>` | 私有频道批量 |

消息文案里夹着链接也能识别（取第一个 `t.me` 链接）。

### 登录

1. 到 <https://my.telegram.org/apps> 建一个应用，拿到 `api_id`（数字）和 `api_hash`。
2. 在「设置 → Telegram」填 api_id / api_hash / 手机号，点「保存设置」。
3. 点「登录」——验证码发到你的 Telegram，弹窗填入即可。开了两步验证还要填密码。
4. 状态显示「已登录」后，回到采集页切到「Telegram 文件」类型，粘链接开始。

私有频道需要先用自己的账号加入该频道，Telethon 才能读到消息。

### 频道批量：一行一个文件

频道链接展开后，表格会立刻从「一行链接」变成「一行一个文件」，
同一频道里的每条带文件的消息各占一行，可单独看它的采集与打包状态。
一次最多翻几条由「频道最多翻几条」控制（CLI `--telegram-limit`），默认 50，上限 500。

重复运行时默认跳过已下载的文件（按「消息 ID + 文件序号」记在
`tool/config/state/telegram.json`）；要重下就关掉「跳过已下载的文件」或加 `--no-skip-downloaded`。

### session 与隐私

- session 是本地 SQLite 文件（`tool/config/state/telegram`），只在本机使用，不上传。
- 文件先下载到 `work/download/<文件名>-<消息ID>/`，后续流水线再处理。
- 下载失败的单条不会拖垮整批：日志里记原因，表格对应行标失败。

---

## TeraBox / PikPak 采集

采集页切到「TeraBox / PikPak 分享」，粘贴分享链接即可：

- 提取码可以写在链接里（`?pwd=xxxx` / `提取码: xxxx`），也可以填在采集页的「提取码」输入框；
- 匿名访问被要求登录 / Cookie 失效时，在「设置 → 分享与传输 → TeraBox / PikPak 采集」填浏览器里的 `ndus` 值或整段 Cookie，命令行可加 `--terabox-cookie`；
- 一个分享里只有一个顶层文件/目录时单独成项；多个顶层条目会作为一个处理项一起打包；
- **PikPak 链接目前只识别，暂不支持自动下载**，会明确提示需要手动处理。

```bash
python main.py --cli -k terabox -s "https://www.terabox.com/s/1abcDEF?pwd=12ab"
```

---

## 代理

在「设置 → 代理」填好，保存后生效。代理配置对 Telegram 和普通 HTTP 请求
（网盘、站点）是分开的：

| 类型 | Telegram | 网盘 / 站点 | 说明 |
| --- | --- | --- | --- |
| SOCKS5 / SOCKS4 / HTTP | 支持 | 支持 | 通用代理 |
| MTProxy | 支持 | 不支持 | Telegram 专用协议，requests 用不了 |

「生效范围」默认是「仅 Telegram」——Telegram 走代理不影响网盘直连；
改成「全部网络请求」时网盘与站点也一起走代理。

填好之后点「测试代理」，会实际连一次并显示出口 IP，确认地址、端口、账号密码都对。

命令行也可以直接覆盖：

```bash
python main.py --cli -k telegram -s "https://t.me/xxx/123" \
  --proxy "socks5://user:pass@1.2.3.4:1080" --proxy-scope all
```

地址支持这些写法：

| 写法 | 含义 |
| --- | --- |
| `socks5://127.0.0.1:7890` | 无认证 |
| `socks5://user:pass@1.2.3.4:1080` | 带账号密码 |
| `http://1.2.3.4:8080` | HTTP 代理 |
| `1.2.3.4:7890` | 缺协议时按 SOCKS5 处理 |
| `mtproxy://1.2.3.4:443#secret` | MTProxy，密钥跟在 `#` 后 |
| `tg://proxy?server=1.2.3.4&port=443&secret=xxx` | MTProxy 机器分享的标准链接 |

MTProxy 机器给的链接里 secret 常是 base64，直接粘进「MTProxy 密钥」即可。

---

## 处理流程

| # | 阶段 | 说明 |
| --- | --- | --- |
| 1 | 采集 | 本地路径直接收；百度分享「转存 → 下载」；TeraBox 分享走网页接口下载；Telegram 链接用 Telethon 下载文件到工作目录 |
| 2 | 下载 | 采集阶段已落地到本地，这里做存在性校验 |
| 3 | 解压 | 先试空密码，再按密码本顺序试，命中即停 |
| 4 | 清理广告 | 按关键词删文件/目录（可自定义），只删真正空掉的目录 |
| 5 | 展平 | 多层嵌套压成一层，`视频`/`自拍`/`图片` 这类类别目录保留 |
| 6 | 重命名 | 每个类别内按自然排序重编号 `001.jpg`、`002.jpg`… |
| 7 | EXIF | 读取方向/机型/拍摄时间；按设置清除定位或全部元数据（字节级摘除，不重编码） |
| 8 | 打包 | 内层 `7z + zstd`（可加密、可加密文件名）→ 外层 `lz4`，产物在成品目录 |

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

### EXIF 处理

采集来的图往往带 GPS、机型、软件串，打包后的原图会直接分发给下载者。
第 7 阶段按设置处理（设置页「EXIF 元数据」）：

| 方式 | 效果 |
| --- | --- |
| 全部清除（默认） | 摘掉 JPEG 的 APP1(EXIF)/APP13(IPTC)/COM、PNG 的 eXIf/tEXt、WebP 的 EXIF/XMP |
| 只清除定位 | 重写 EXIF 段，删掉 GPS IFD，机型与拍摄时间保留（需要 Pillow） |
| 原样保留 | 不动文件，只在日志里报告「有几张带定位」 |

清除是**字节级手术，不重新编码**：像素数据、量化表、色度抽样全部原样，原图没有任何画质损失。

---

## 网盘凭据

「百度分享链接」采集需要已授权的百度盘账号（在「存储」页填 cookie / token），
用来把分享文件转存到自己的网盘再下载。Telegram 与本地文件不需要任何网盘凭据。

---

## 配置与日志

配置：`tool/config/settings.json`（工作目录、密码本、清理规则、Telegram 凭据等）。
状态：`tool/config/state/` 下有 `telegram`（登录 session）、`telegram.json`（已下载清单）。
日志：界面「日志」页可导出；命令行直接打到标准输出，`--verbose` 更详细。

---

## 排错

| 现象 | 处理 |
| --- | --- |
| Telegram 提示「未登录」 | 设置 → Telegram 填好凭据并点「登录」；命令行首次会自动问验证码 |
| 私有频道读不到消息 | 先用自己的 Telegram 账号加入该频道 |
| `api_id 应为数字` | api_id 是纯数字，别把 api_hash 填进去 |
| 验证码错误 / 过期 | 重新点「登录」获取新验证码 |
| 打包失败 | 确认 7-Zip 是 ZS 分支（有 zstd/lz4），`python main.py --check` 看工具链 |
| 频道的某条没下载 | 看日志里该条的原因；可能是单文件失败，不影响其它条 |
| 中文乱码（Windows 控制台） | 程序已强制 UTF-8 输出，无需手动 `chcp` |

---

## 代码结构

```
tool/
├── main.py                 入口：界面 / --check / --cli
├── app/
│   ├── core/               配置、事件总线、进程与取消工具、文件名处理、代理
│   ├── netdisk/            百度 / 阿里云 / OneDrive / 夸克 / TeraBox 等网盘适配
│   ├── pipeline/
│   │   ├── collector.py    采集器接口与注册表
│   │   ├── telegram.py     Telegram 采集（链接解析 / 登录 / 下载）
│   │   ├── sevenzip.py     7z 解压与 zstd+lz4 压缩
│   │   ├── cleaner.py      广告清理
│   │   ├── flatten.py      展平与序号重命名
│   │   ├── exif.py         EXIF 字节级处理
│   │   ├── packer.py       双段打包
│   │   └── runner.py       8 阶段编排
│   └── ui/                 Pyzed 界面（app + views）
├── tests/                  unittest 测试
└── bin/                    随包分发的 7-Zip / ffmpeg
```
