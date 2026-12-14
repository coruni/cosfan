"""设置页：分组表单，只改内存里的 form，点「保存」才落到 settings.json。"""

from __future__ import annotations

from functools import partial
from typing import Any

import pyzed as pz
from pyzed import ui

from ...netdisk import available_kinds
from . import common

#: 图站下载方式：(配置值, 界面标签)
GALLERYEPIC_MODES: list[tuple[str, str]] = [
    ("auto", "自动（有链接用网盘，否则预览图）"),
    ("link", "只用网盘链接（原图）"),
    ("cdn", "只用 CDN 预览图（无人值守）"),
]

SHARE_PLATFORMS: list[tuple[str, str]] = [("", "跟随第一个启用的存储")] + [
    (cls.kind, cls.label) for cls in available_kinds()
]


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

    groups = pz.column(
        [
            _paths(app),
            _archive(app),
            _passwords(app),
            _cleaner(app),
            _layout(app),
            _avif(app),
            _site(app),
            _share(app),
            _galleryepic(app),
            _transfer(app),
            _toolchain(app),
        ],
        spacing=14,
        padding=(0, 2, 8, 2),
    )

    return pz.column(
        [header, pz.scrollable(groups, height="fill")],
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


def _galleryepic(app: Any) -> Any:
    return ui.settings_group(
        "图站（GalleryEpic）",
        [
            _pair(
                _text(
                    app,
                    "galleryepic_base_url",
                    "站点地址",
                    hint="galleryepic.com 只是导航页，实际站点例如 https://galleryepic.xyz",
                ),
                common.form_row(
                    "页面语言",
                    common.choice(
                        [("zh", "中文"), ("en", "English")],
                        app.form.get("galleryepic_locale", "zh"),
                        partial(app.set_form, "galleryepic_locale"),
                    ),
                    vertical=True,
                ),
            ),
            _pair(
                _num(app, "galleryepic_max_pages", "最多翻页", hint="0 = 翻到末页", low=0, high=200),
                _num(app, "galleryepic_max_items", "最多套数", hint="每个输入行", low=0, high=1000),
            ),
            common.form_row(
                "下载方式",
                common.choice(
                    GALLERYEPIC_MODES,
                    app.form.get("galleryepic_download_mode", "auto"),
                    partial(app.set_form, "galleryepic_download_mode"),
                ),
                description="下载页用系统浏览器打开：过完人机验证后点 TeraBox / PikPak，"
                "把链接粘回弹窗。工具不会自动绕过验证。",
                vertical=True,
            ),
            _text(
                app,
                "galleryepic_terabox_cookie",
                "TeraBox Cookie（可选）",
                hint="匿名下载被拒时，从浏览器复制含 ndus 的 Cookie；只留在本机",
                secure=True,
            ),
            _pair(
                _flag(
                    app,
                    "galleryepic_reuse_link_cache",
                    "复用已解析的下载链接",
                    hint="同一作品第二次运行不再要求粘贴链接",
                ),
                _num(
                    app,
                    "galleryepic_link_cache_hours",
                    "链接有效期（小时）",
                    low=1,
                    high=720,
                ),
            ),
            _flag(
                app,
                "galleryepic_skip_downloaded",
                "跳过已下载的作品",
                hint="本地文件仍在工作目录时不再下载",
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


__all__ = ["GALLERYEPIC_MODES", "SHARE_PLATFORMS", "build"]
