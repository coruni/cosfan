"""设置页：分组表单，只改内存里的 form，点「保存」才落到 settings.json。"""

from __future__ import annotations

from functools import partial
from typing import Any

import pyzed as pz
from pyzed import ui

from ...netdisk import available_kinds
from ...core.proxy import PROXY_SCOPES, PROXY_TYPES
from ...pipeline.exif import MODES as EXIF_MODES
from . import common

SHARE_PLATFORMS: list[tuple[str, str]] = [("", "跟随第一个启用的存储")] + [
    (cls.kind, cls.label) for cls in available_kinds()
]


#: 设置分段：(键, 名称, 图标)。一页堆十来个分组太长，切成几段一次只看一块。
SECTIONS: list[tuple[str, str, str]] = [
    ("basic", "基本", "folder-open"),
    ("archive", "打包", "package"),
    ("clean", "清理与整理", "sparkles"),
    ("image", "图片", "image"),
    ("site", "站点", "globe"),
    ("telegram", "Telegram", "send"),
    ("proxy", "代理", "route"),
    ("transfer", "分享与传输", "share-2"),
]

#: 每段由哪几个分组拼成（函数在本模块末尾绑定，见 SECTION_PARTS）
SECTION_KEYS: dict[str, tuple[str, ...]] = {
    "basic": ("paths", "toolchain"),
    "archive": ("archive", "passwords"),
    "clean": ("cleaner", "layout"),
    "image": ("avif", "exif"),
    "site": ("site",),
    "telegram": ("telegram",),
    "proxy": ("proxy",),
    "transfer": ("terabox", "share", "transfer"),
}


def build(app: Any) -> Any:
    header = pz.flex(
        [
            pz.flex(
                [
                    ui.heading("设置", level=3),
                    ui.label(
                        "处理参数、密码本、清理规则与站点接入",
                        size="sm",
                        color="text_muted",
                    ),
                ],
                align="center",
                gap=10,
            ),
            pz.space(width="fill"),
            ui.button("恢复默认", icon="rotate-ccw", variant="ghost", size="sm", on_press=app.reset_form),
            ui.button("保存设置", icon="save", size="sm", on_press=app.save_settings),
        ],
        align="center",
    )

    current = app.settings_section or "basic"
    if current not in SECTION_KEYS:
        current = "basic"

    nav = pz.column(
        [
            ui.button(
                label,
                icon=icon,
                variant="ghost",
                full_width=True,
                selected=current == key,
                on_press=partial(app.set_settings_section, key),
            )
            for key, label, icon in SECTIONS
        ],
        spacing=2,
        padding=(0, 0, 6, 0),
    )

    groups = pz.column(
        [SECTION_PARTS[key](app) for key in SECTION_KEYS[current]],
        spacing=14,
        padding=(0, 2, 8, 2),
    )

    body = pz.row(
        [
            pz.container(nav, width=132, height="fill"),
            pz.container(pz.scrollable(groups, height="fill"), width="fill", height="fill"),
        ],
        spacing=12,
        height="fill",
        align="start",
    )

    return pz.column(
        [header, body],
        spacing=10,
        padding=12,
        height="fill",
    )


# ---------------------------------------------------------------------------
# 各分组
# ---------------------------------------------------------------------------


def _text(app: Any, key: str, label: str, *, hint: str = "", secure: bool = False, mono: bool = False) -> Any:
    return common.form_row(
        label,
        ui.input(
            app.form.get(key, ""),
            partial(app.set_form, key),
            size="sm",
            secure=secure,
            mono=mono,
            id=f"form-{key}",
        ),
        description=hint or None,
        vertical=True,
    )


def _num(app: Any, key: str, label: str, *, hint: str = "", low: int, high: int) -> Any:
    return common.form_row(
        label,
        common.number_input(
            app.form.get(key, ""), partial(app.set_form, key), low=low, high=high
        ),
        description=hint or None,
        vertical=True,
    )


def _flag(app: Any, key: str, label: str, *, hint: str = "") -> Any:
    return common.form_row(
        label,
        ui.switch(bool(app.flags.get(key)), partial(app.set_flag, key)),
        description=hint or None,
    )


def _tags(app: Any, key: str, label: str, *, hint: str = "", placeholder: str = "") -> Any:
    return common.form_row(
        label,
        ui.tag_input(
            list(app.lists.get(key, [])),
            partial(app.set_list, key),
            placeholder=placeholder or "回车添加",
            id=f"tags-{key}",
        ),
        description=hint or None,
        vertical=True,
    )


def _pair(*children: Any) -> Any:
    return pz.grid(children, columns=["1fr", "1fr"], spacing=14, width="fill")


def _paths(app: Any) -> Any:
    return ui.settings_group(
        "目录",
        [
            common.form_row(
                "工作目录",
                ui.path_input(
                    app.form.get("work_dir", ""),
                    partial(app.set_form, "work_dir"),
                    folder=True,
                ),
                description="下载、解压、打包的临时区，处理成功后会自动清理子目录",
                vertical=True,
            ),
            common.form_row(
                "成品目录",
                ui.path_input(
                    app.form.get("output_dir", ""),
                    partial(app.set_form, "output_dir"),
                    folder=True,
                ),
                description=".7z.lz4 输出到这里",
                vertical=True,
            ),
        ],
    )


def _archive(app: Any) -> Any:
    return ui.settings_group(
        "打包",
        [
            _text(
                app,
                "archive_password",
                "打包密码",
                hint="密码与文件名加密作用在 7z 内层；外层 lz4 是标准压缩帧，本身不支持加密",
                secure=True,
            ),
            _flag(app, "encrypt_header", "加密文件名（-mhe=on）", hint="不开则连目录结构都看得到"),
            _pair(
                _num(app, "zstd_level", "zstd 等级", hint="内层 1–22", low=1, high=22),
                _num(app, "lz4_level", "lz4 等级", hint="外层 1–12", low=1, high=12),
            ),
        ],
    )


def _passwords(app: Any) -> Any:
    return ui.settings_group(
        "解压密码本",
        [
            _tags(
                app,
                "password_list",
                "候选密码",
                hint="先试空密码，再按这里的顺序依次尝试，命中即停",
                placeholder="输入密码后回车",
            )
        ],
    )


def _cleaner(app: Any) -> Any:
    return ui.settings_group(
        "广告清理",
        [
            _tags(
                app,
                "ad_patterns",
                "广告文件名 / 目录名关键词",
                hint="子串匹配，不区分大小写；清空则使用内置默认规则",
            ),
            _flag(app, "prune_empty_dirs", "清理后删除空目录", hint="只删真正空的目录"),
        ],
    )


def _layout(app: Any) -> Any:
    return ui.settings_group(
        "目录整理",
        [
            _tags(
                app,
                "keep_dirs",
                "保留的类别目录",
                hint="这些目录不会被压平，文件会被归到同名类别下",
            ),
            _pair(
                _text(app, "fallback_category", "兜底类别名", hint="识别不出类型时归到这里"),
                _num(app, "rename_padding", "序号位数", hint="3 → 001", low=1, high=8),
            ),
            _flag(
                app,
                "rename_before_flatten",
                "先重命名再展平",
                hint="默认关闭：先展平再重命名，序号才连续；开启后可能出现重名后缀",
            ),
        ],
    )


def _avif(app: Any) -> Any:
    return ui.settings_group(
        "预览图（AVIF）",
        [
            _flag(
                app,
                "avif_enabled",
                "生成 AVIF 预览图",
                hint="打包用原图，站点用预览；站点没配置时这一步自动跳过",
            ),
            _pair(
                _num(app, "avif_max_size", "长边上限 px", low=320, high=8192),
                _num(app, "avif_crf", "质量 CRF", hint="越小越清晰也越大", low=0, high=63),
            ),
            _pair(
                _num(app, "avif_speed", "速度档", hint="6 比 0 快约二十倍", low=0, high=8),
                _num(app, "avif_workers", "并发", low=1, high=8),
            ),
        ],
    )


def _exif(app: Any) -> Any:
    return ui.settings_group(
        "EXIF 元数据",
        [
            common.form_row(
                "原图处理",
                common.choice(
                    EXIF_MODES,
                    app.form.get("exif_mode", "strip"),
                    partial(app.set_form, "exif_mode"),
                ),
                description="原图会进下载包直接分发。清理由字节级手术完成——"
                "只摘掉元数据段，不重新编码，画质与量化表完全不变。",
                vertical=True,
            ),
            _pair(
                _flag(
                    app,
                    "exif_rotate",
                    "按方向纠正预览图",
                    hint="手机竖拍不带纠正会在站点上横躺",
                ),
                _flag(
                    app,
                    "exif_strip_preview",
                    "预览图清除元数据",
                    hint="公开图片不该带 GPS 与设备指纹",
                ),
            ),
        ],
    )


def _site(app: Any) -> Any:
    return ui.settings_group(
        "站点",
        [
            _flag(app, "site_enabled", "启用站点发布", hint="关闭后只做本地整理与打包"),
            _text(
                app,
                "site_base_url",
                "站点地址",
                hint="例如 http://127.0.0.1:4321 或 https://cosfan.example.com",
            ),
            _text(
                app,
                "site_token",
                "入库密钥（ingest_token）",
                hint="与站点 configs 表里的 ingest_token 一致",
                secure=True,
            ),
            _pair(
                _text(app, "site_default_category", "兜底分类", hint="解析不出 coser 时用它"),
                _num(app, "site_upload_workers", "上传并发", low=1, high=8),
            ),
            _pair(
                _flag(app, "site_auto_publish", "直接发布", hint="关掉则只存草稿"),
                _flag(app, "site_nsfw", "标记为 NSFW"),
            ),
            _text(
                app,
                "site_title_template",
                "标题模板",
                hint="留空自动生成；可用 {coser} {work} {character} {raw}",
            ),
            common.form_row(
                "正文模板",
                pz.container(
                    ui.editor(
                        f"form-site-content-{app.form_epoch}",
                        app.form.get("site_content_template", ""),
                        language="markdown",
                        gutter=False,
                        active_line=False,
                        wrap=True,
                        height="fill",
                        placeholder="留空自动生成；可用 {coser} {work} {character} {title} {image_count} {video_count}",
                        on_change=partial(app.set_form, "site_content_template"),
                    ),
                    height=130,
                    border_color=app.resolved_theme().border,
                    border_width=1.0,
                    radius=app.resolved_theme().radius_sm,
                    clip=True,
                ),
                description="每行一段，留空则用内置规则",
                vertical=True,
            ),
            pz.flex(
                [
                    ui.button(
                        "测试连接",
                        icon="plug-zap",
                        variant="ghost",
                        size="sm",
                        loading=app.site_busy,
                        on_press=app.test_site,
                    ),
                    ui.label(app.site_status, size="sm", color="text_muted"),
                ],
                align="center",
                gap=8,
            ),
        ],
    )


def _terabox(app: Any) -> Any:
    return ui.settings_group(
        "TeraBox / PikPak 采集",
        [
            _text(
                app,
                "terabox_cookie",
                "ndus Cookie",
                hint="可选：匿名访问被要求登录时，从浏览器请求头复制 ndus 的值或整段 Cookie",
                secure=True,
                mono=True,
            ),
            common.hint(
                "采集页切换到「TeraBox / PikPak 分享」类型后粘贴分享链接；"
                "PikPak 链接目前仅识别，暂不支持自动下载。"
            ),
        ],
    )


def _share(app: Any) -> Any:
    return ui.settings_group(
        "分享链接",
        [
            _flag(
                app,
                "share_permanent",
                "要求永久有效",
                hint="百度用 period=0，夸克用 expired_type=4；OneDrive 由租户策略决定",
            ),
            _pair(
                _text(app, "share_password", "自定义提取码", hint="留空让网盘自动生成"),
                common.form_row(
                    "用哪个网盘建分享",
                    common.choice(
                        SHARE_PLATFORMS,
                        app.form.get("share_platform", ""),
                        partial(app.set_form, "share_platform"),
                    ),
                    vertical=True,
                ),
            ),
        ],
    )


def _telegram(app: Any) -> Any:
    return ui.settings_group(
        "Telegram 文件采集",
        [
            ui.label(
                "用 Telethon 从 t.me 链接下载文件：单条消息链接下单个文件，频道链接展开成逐条下载。"
                "api_id / api_hash 到 https://my.telegram.org/apps 申请。",
                size="sm",
                color="text_muted",
                wrap=True,
            ),
            _pair(
                _text(app, "telegram_api_id", "api_id", hint="纯数字，如 12345678"),
                _text(app, "telegram_api_hash", "api_hash", hint="32 位十六进制字符串", secure=True),
            ),
            common.form_row(
                "手机号",
                pz.flex(
                    [
                        pz.flex_item(
                            _text(
                                app,
                                "telegram_phone",
                                "手机号",
                                hint="带国家区号，如 +8613800138000",
                            ),
                            grow=1,
                        ),
                    ],
                    gap=8,
                ),
                vertical=True,
            ),
            ui.divider(),
            ui.heading("登录", level=5),
            common.form_row(
                "登录状态",
                pz.flex(
                    [
                        ui.button(
                            "登录",
                            icon="log-in",
                            size="sm",
                            variant="outline",
                            loading=app.telegram_busy,
                            on_press=app.login_telegram,
                        ),
                        ui.button(
                            "检查状态",
                            icon="refresh-cw",
                            size="sm",
                            variant="ghost",
                            on_press=app.check_telegram_login,
                        ),
                        ui.label(app.telegram_status, size="sm", color="text_muted", wrap=True),
                    ],
                    align="center",
                    gap=10,
                ),
                description="首次登录会发验证码到你的 Telegram，弹窗填入即可；"
                "session 保存在本机 config/state，之后不用重复登录。改完凭据记得先「保存设置」。",
                vertical=True,
            ),
            ui.divider(),
            _pair(
                _num(
                    app,
                    "telegram_channel_limit",
                    "频道最多翻几条",
                    hint="1-500，默认 50",
                    low=1,
                    high=500,
                ),
                _flag(
                    app,
                    "telegram_skip_downloaded",
                    "跳过已下载的文件",
                    hint="同一消息重复运行时不再下载",
                ),
            ),
        ],
    )


def _proxy(app: Any) -> Any:
    return ui.settings_group(
        "代理",
        [
            ui.label(
                "Telegram 常用 SOCKS5；机场给的是 socks5://user:pass@host:port 这种格式，"
                "照着填即可。MTProxy 机器给的 tg://proxy?server=..&port=..&secret=.. 链接，"
                "把 server / port / secret 分别填到对应字段也一样。",
                size="sm",
                color="text_muted",
                wrap=True,
            ),
            common.form_row(
                "代理类型",
                common.choice(
                    PROXY_TYPES,
                    str(app.form.get("proxy_type", "socks5") or "socks5"),
                    partial(app.set_form, "proxy_type"),
                    width="fill",
                ),
                description="SOCKS5 / SOCKS4 / HTTP 通用；MTProxy 仅 Telegram 可用",
                vertical=True,
            ),
            common.form_row(
                "服务器地址",
                ui.input(
                    app.form.get("proxy_host", ""),
                    partial(app.set_form, "proxy_host"),
                    size="sm",
                    mono=True,
                    placeholder="127.0.0.1",
                    id="form-proxy_host",
                ),
                description="代理服务器域名或 IP",
                vertical=True,
            ),
            common.form_row(
                "端口",
                common.number_input(
                    app.form.get("proxy_port", ""),
                    partial(app.set_form, "proxy_port"),
                    low=1,
                    high=65535,
                ),
                description="代理端口，如 7890",
                vertical=True,
            ),
            _pair(
                _text(
                    app,
                    "proxy_username",
                    "账号",
                    hint="没有就留空",
                ),
                _text(
                    app,
                    "proxy_password",
                    "密码",
                    hint="没有就留空",
                    secure=True,
                ),
            ),
            _text(
                app,
                "proxy_secret",
                "MTProxy 密钥",
                hint="十六进制或 base64；只有选了 MTProxy 才需要",
                mono=True,
            ),
            common.form_row(
                "生效范围",
                common.choice(
                    PROXY_SCOPES,
                    str(app.form.get("proxy_scope", "telegram") or "telegram"),
                    partial(app.set_form, "proxy_scope"),
                    width="fill",
                ),
                description="默认只有 Telegram 走代理；选「全部网络请求」时网盘与站点也一起走",
                vertical=True,
            ),
            common.form_row(
                "连通性",
                pz.flex(
                    [
                        ui.button(
                            "测试代理",
                            icon="plug",
                            variant="outline",
                            size="sm",
                            loading=app.proxy_busy,
                            on_press=app.test_proxy,
                        ),
                        ui.label(
                            app.proxy_status,
                            size="sm",
                            color="text_muted",
                            wrap=True,
                        ),
                    ],
                    align="center",
                    gap=10,
                ),
                description="用当前填写的代理连一次 Telegram 的测试接口，"
                "确认地址、端口、账号密码都对",
                vertical=True,
            ),
        ],
    )


def _transfer(app: Any) -> Any:
    return ui.settings_group(
        "传输",
        [
            pz.grid(
                [
                    _num(app, "download_retries", "下载重试", low=0, high=10),
                    _num(app, "upload_retries", "上传重试", low=0, high=10),
                    _num(app, "chunk_size_mb", "分片大小 (MB)", low=1, high=64),
                ],
                columns=["1fr", "1fr", "1fr"],
                spacing=14,
                width="fill",
            ),
            _flag(
                app,
                "cleanup_after_pack",
                "打包成功后清理中间产物",
                hint="关掉可以保留解压出来的目录，方便复核",
            ),
        ],
    )


def _toolchain(app: Any) -> Any:
    return ui.settings_group(
        "运行环境",
        [
            pz.flex(
                [
                    ui.label(app.toolchain_text, size="sm", mono=True, color="text_muted"),
                    pz.space(width="fill"),
                    ui.button(
                        "重新检测",
                        icon="refresh-cw",
                        variant="ghost",
                        size="sm",
                        on_press=app.refresh_toolchain,
                    ),
                ],
                align="start",
                gap=8,
            ),
            common.hint(
                "7z 必须可用（打包/解压都靠它）；ffmpeg 只在视频相关处理时需要。"
                "可用环境变量 SEVENZIP_PATH / FFMPEG_PATH 覆盖路径。"
            ),
        ],
    )


__all__ = [
    "SECTIONS",
    "EXIF_MODES",
    "PROXY_SCOPES",
    "PROXY_TYPES",
    "SHARE_PLATFORMS",
    "build",
]



#: 分段 → 构建函数。放在文件末尾，函数都定义完了再绑。
SECTION_PARTS: dict[str, Any] = {
    "paths": _paths,
    "toolchain": _toolchain,
    "archive": _archive,
    "passwords": _passwords,
    "cleaner": _cleaner,
    "layout": _layout,
    "avif": _avif,
    "exif": _exif,
    "site": _site,
    "telegram": _telegram,
    "terabox": _terabox,
    "proxy": _proxy,
    "share": _share,
    "transfer": _transfer,
}
