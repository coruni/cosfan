"""设置页：目录、压缩参数、密码本、清理规则、环境自检。

表单只读写 `controller.settings`，不直接落盘——
落盘交给 `controller.save_settings()`，这样「保存」和「开始处理前自动同步」
走的是同一条路径，不会出现两套逻辑写出不同的配置。
"""

from __future__ import annotations

import threading
import tkinter as tk
from typing import TYPE_CHECKING

import customtkinter as ctk

from ...core.binaries import probe_toolchain
from ...core.config import DEFAULT_AD_PATTERNS, DEFAULT_KEEP_DIRS, AppSettings
from ...netdisk import available_kinds
from ...site.client import SiteClient
from ..theme import METRICS, mono_font, ui_font
from ..widgets import (
    Card,
    DeferredBuild,
    Hint,
    PathPicker,
    TextAreaField,
    ToggleRow,
)

if TYPE_CHECKING:
    from ..app import AppController

#: 图站下载方式：(配置值, 界面标签)
GALLERYEPIC_MODES: list[tuple[str, str]] = [
    ("auto", "自动（有链接用网盘，否则预览图）"),
    ("link", "只用网盘链接（原图）"),
    ("cdn", "只用 CDN 预览图（无人值守）"),
]


def _parse_int(text: str, default: int, low: int, high: int) -> int:
    """容错的整数输入：非法或越界都退回边界值。"""
    try:
        value = int(float(text))
    except (TypeError, ValueError):
        return default
    return max(low, min(value, high))


class SettingsPage(ctk.CTkFrame):
    """全局设置。"""

    def __init__(self, master: tk.Misc, controller: AppController) -> None:
        palette = controller.palette
        super().__init__(master, fg_color=palette.bg)
        self.controller = controller
        self.palette = palette

        self._build()

    # ---------------------------------------------------------------- 构建

    def _build(self) -> None:
        p = self.palette

        header = ctk.CTkFrame(self, fg_color="transparent")
        header.pack(fill="x", pady=(0, METRICS.gap))

        ctk.CTkLabel(
            header, text="设置", font=ui_font(18, "bold"), text_color=p.text, anchor="w"
        ).pack(side="left")

        ctk.CTkButton(
            header,
            text="保存设置",
            width=96,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.accent,
            hover_color=p.accent_hover,
            text_color="#ffffff",
            font=ui_font(12, "bold"),
            command=self._on_save,
        ).pack(side="right")

        ctk.CTkButton(
            header,
            text="恢复默认",
            width=88,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text_muted,
            font=ui_font(12),
            command=self._on_reset,
        ).pack(side="right", padx=(0, 8))

        scroll = ctk.CTkScrollableFrame(self, fg_color="transparent")
        scroll.pack(fill="both", expand=True)

        # 十个卡片一次建完要一秒多，期间界面不响应。
        # 交给 DeferredBuild 分帧建：点进来立刻看到「目录」，其余逐块补上。
        self._builders = DeferredBuild(
            self,
            [
                lambda: self._build_paths(scroll),
                lambda: self._build_archive(scroll),
                lambda: self._build_passwords(scroll),
                lambda: self._build_cleaner(scroll),
                lambda: self._build_layout(scroll),
                lambda: self._build_avif(scroll),
                lambda: self._build_site(scroll),
                lambda: self._build_share(scroll),
                lambda: self._build_galleryepic(scroll),
                lambda: self._build_transfer(scroll),
                lambda: self._build_toolchain(scroll),
            ],
        )
        self._builders.start()

    def ensure_ready(self) -> None:
        """把所有延迟构建的卡片补齐（保存前调用）。"""
        builders = getattr(self, "_builders", None)
        if builders is not None:
            builders.flush()

    def _build_paths(self, parent: tk.Misc) -> None:
        p = self.palette
        card = Card(parent, palette=p, title="目录")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.work_picker = PathPicker(
            card.content,
            palette=p,
            label="工作目录",
            value=self.controller.settings.work_dir,
            mode="directory",
            hint="下载、解压、打包的临时区，处理成功后会自动清空子目录",
        )
        self.work_picker.pack(fill="x")

        self.output_picker = PathPicker(
            card.content,
            palette=p,
            label="成品目录",
            value=self.controller.settings.output_dir,
            mode="directory",
        )
        self.output_picker.pack(fill="x", pady=(10, 0))

    def _build_archive(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="打包", subtitle="7z(zstd) → lz4 两段压缩")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.archive_password = ctk.CTkEntry(
            card.content,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            placeholder_text="留空则不加密",
            placeholder_text_color=p.text_dim,
            show="●",
            font=ui_font(12),
        )
        ctk.CTkLabel(
            card.content, text="打包密码", font=ui_font(12), text_color=p.text_muted, anchor="w"
        ).pack(fill="x")
        self.archive_password.pack(fill="x", pady=(4, 0))
        if settings.archive_password:
            self.archive_password.insert(0, settings.archive_password)

        Hint(
            card.content,
            text="密码与文件名加密作用在 7z 内层；外层 lz4 是标准压缩帧，本身不支持加密",
            palette=p,
            wrap=760,
        ).pack(fill="x", pady=(4, 8))

        self.encrypt_header = ToggleRow(
            card.content,
            palette=p,
            title="加密文件名（-mhe=on）",
            hint="开启后，不解压连目录结构和文件名都看不到",
            value=settings.encrypt_header,
        )
        self.encrypt_header.pack(fill="x", pady=(0, 10))

        levels = ctk.CTkFrame(card.content, fg_color="transparent")
        levels.pack(fill="x")

        self.zstd_level = self._number_field(
            levels,
            label="zstd 等级",
            value=settings.zstd_level,
            hint="内层，1–22",
            low=1,
            high=22,
        )
        self.zstd_level.pack(side="left", fill="x", expand=True)

        self.lz4_level = self._number_field(
            levels,
            label="lz4 等级",
            value=settings.lz4_level,
            hint="外层，1–12",
            low=1,
            high=12,
        )
        self.lz4_level.pack(side="left", fill="x", expand=True, padx=(12, 0))

    def _number_field(
        self,
        master: tk.Misc,
        *,
        label: str,
        value: int,
        hint: str = "",
        low: int,
        high: int,
    ) -> ctk.CTkFrame:
        """数字输入框。范围限制在读取时由 _parse_int 兜底。"""
        p = self.palette
        box = ctk.CTkFrame(master, fg_color="transparent")

        ctk.CTkLabel(
            box, text=label, font=ui_font(12), text_color=p.text_muted, anchor="w"
        ).pack(fill="x")

        entry = ctk.CTkEntry(
            box,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            font=mono_font(11),
        )
        entry.pack(fill="x", pady=(4, 0))
        entry.insert(0, str(value))
        setattr(box, "entry", entry)
        setattr(box, "_bounds", (low, high, value))

        if hint:
            Hint(box, text=hint, palette=p).pack(fill="x", pady=(3, 0))
        return box

    def _build_passwords(self, parent: tk.Misc) -> None:
        p = self.palette
        card = Card(parent, palette=p, title="解压密码本", subtitle="按顺序试探")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.password_list = TextAreaField(
            card.content,
            palette=p,
            label="候选密码（每行一个）",
            value="\n".join(self.controller.settings.password_list),
            height=88,
            hint="先试空密码，再按这里的顺序依次尝试，命中即停。常见密码如站点域名、数字串都可以先写上",
        )
        self.password_list.pack(fill="x")

    def _build_cleaner(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="广告清理", subtitle="子串匹配，不区分大小写")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.ad_patterns = TextAreaField(
            card.content,
            palette=p,
            label="广告文件名 / 目录名关键词（每行一个）",
            value="\n".join(settings.ad_patterns),
            height=110,
            hint="命中的文件和目录会被删除；清空则使用内置默认规则",
        )
        self.ad_patterns.pack(fill="x")

        self.prune_empty_dirs = ToggleRow(
            card.content,
            palette=p,
            title="清理后删除空目录",
            hint="只删真正空的目录，不会误删有内容的分类文件夹",
            value=settings.prune_empty_dirs,
        )
        self.prune_empty_dirs.pack(fill="x", pady=(10, 0))

    def _build_layout(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="目录整理", subtitle="展平 + 序号重命名")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.keep_dirs = TextAreaField(
            card.content,
            palette=p,
            label="保留的类别目录（每行一个）",
            value="\n".join(settings.keep_dirs),
            height=88,
            hint="这些目录不会被压平，文件会被归到同名类别下，实现「类型区分保留」",
        )
        self.keep_dirs.pack(fill="x")

        row = ctk.CTkFrame(card.content, fg_color="transparent")
        row.pack(fill="x", pady=(10, 0))

        self.fallback_category = self._text_field(
            row,
            label="兜底类别名",
            value=settings.fallback_category,
            hint="识别不出类型时归到这里",
        )
        self.fallback_category.pack(side="left", fill="x", expand=True)

        self.rename_padding = self._number_field(
            row, label="序号位数", value=settings.rename_padding, hint="1 → 001", low=1, high=8
        )
        self.rename_padding.pack(side="left", fill="x", expand=True, padx=(12, 0))

        self.rename_before_flatten = ToggleRow(
            card.content,
            palette=p,
            title="先重命名再展平",
            hint="默认关闭：先展平再重命名，序号才连续；开启后严格按原顺序，但可能出现重名后缀",
            value=settings.rename_before_flatten,
        )
        self.rename_before_flatten.pack(fill="x", pady=(12, 0))

    def _text_field(self, master: tk.Misc, *, label: str, value: str, hint: str = "") -> ctk.CTkFrame:
        p = self.palette
        box = ctk.CTkFrame(master, fg_color="transparent")
        ctk.CTkLabel(
            box, text=label, font=ui_font(12), text_color=p.text_muted, anchor="w"
        ).pack(fill="x")
        entry = ctk.CTkEntry(
            box,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            font=ui_font(12),
        )
        entry.pack(fill="x", pady=(4, 0))
        entry.insert(0, value)
        setattr(box, "entry", entry)
        if hint:
            Hint(box, text=hint, palette=p).pack(fill="x", pady=(3, 0))
        return box

    def _build_avif(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="预览图", subtitle="AVIF：打包用原图，站点用预览")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.avif_enabled = ToggleRow(
            card.content,
            palette=p,
            title="生成 AVIF 预览图",
            hint="等比压到长边上限以内再上传站点；站点没配置时这一步会自动跳过",
            value=settings.avif_enabled,
        )
        self.avif_enabled.pack(fill="x")

        row = ctk.CTkFrame(card.content, fg_color="transparent")
        row.pack(fill="x", pady=(12, 0))

        self.avif_max_size = self._number_field(
            row, label="长边上限 px", value=settings.avif_max_size, low=320, high=8192
        )
        self.avif_max_size.pack(side="left", fill="x", expand=True)

        self.avif_crf = self._number_field(
            row, label="质量 CRF", value=settings.avif_crf, low=0, high=63
        )
        self.avif_crf.pack(side="left", fill="x", expand=True, padx=(12, 0))

        self.avif_speed = self._number_field(
            row, label="速度档", value=settings.avif_speed, low=0, high=8
        )
        self.avif_speed.pack(side="left", fill="x", expand=True, padx=(12, 0))

        self.avif_workers = self._number_field(
            row, label="并发", value=settings.avif_workers, low=1, high=8
        )
        self.avif_workers.pack(side="left", fill="x", expand=True, padx=(12, 0))

        Hint(
            card.content,
            text="CRF 越小越清晰也越大；速度档 6 比 0 快约二十倍，体积只大两成。",
            palette=p,
            wrap=760,
        ).pack(fill="x", pady=(8, 0))

    def _build_site(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="站点", subtitle="上传图片并发布文章")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.site_enabled = ToggleRow(
            card.content,
            palette=p,
            title="启用站点发布",
            hint="关闭后只做本地整理与打包，不碰站点",
            value=settings.site_enabled,
        )
        self.site_enabled.pack(fill="x")

        self.site_url = self._text_field(
            card.content,
            label="站点地址",
            value=settings.site_base_url,
            hint="例如 http://127.0.0.1:4321 或 https://cosfan.example.com",
        )
        self.site_url.pack(fill="x", pady=(12, 0))

        token_box = self._text_field(
            card.content,
            label="入库密钥（ingest_token）",
            value=settings.site_token,
            hint="与站点 configs 表里的 ingest_token 一致",
        )
        token_entry: ctk.CTkEntry = getattr(token_box, "entry")
        token_entry.configure(show="●")
        self.site_token = token_box
        self.site_token.pack(fill="x", pady=(10, 0))

        row = ctk.CTkFrame(card.content, fg_color="transparent")
        row.pack(fill="x", pady=(12, 0))

        self.site_category = self._text_field(
            row,
            label="兜底分类",
            value=settings.site_default_category,
            hint="解析不出 coser 时用它",
        )
        self.site_category.pack(side="left", fill="x", expand=True)

        self.site_workers = self._number_field(
            row, label="上传并发", value=settings.site_upload_workers, low=1, high=8
        )
        self.site_workers.pack(side="left", fill="x", expand=True, padx=(12, 0))

        self.site_auto_publish = ToggleRow(
            card.content,
            palette=p,
            title="直接发布",
            hint="关掉则只存草稿，留给你在后台复核",
            value=settings.site_auto_publish,
        )
        self.site_auto_publish.pack(fill="x", pady=(12, 0))

        self.site_nsfw = ToggleRow(
            card.content,
            palette=p,
            title="标记为 NSFW",
            hint="文章会带上限制级标记",
            value=settings.site_nsfw,
        )
        self.site_nsfw.pack(fill="x", pady=(8, 0))

        self.site_title_template = self._text_field(
            card.content,
            label="标题模板（留空自动生成）",
            value=settings.site_title_template,
            hint="可用占位符：{coser} {work} {character} {raw}",
        )
        self.site_title_template.pack(fill="x", pady=(12, 0))

        self.site_content = TextAreaField(
            card.content,
            palette=p,
            label="正文模板（留空自动生成）",
            value=settings.site_content_template,
            height=76,
            hint="可用占位符：{coser} {work} {character} {title} {image_count} {video_count}",
        )
        self.site_content.pack(fill="x", pady=(10, 0))

        bottom = ctk.CTkFrame(card.content, fg_color="transparent")
        bottom.pack(fill="x", pady=(10, 0))

        self.site_status = ctk.CTkLabel(
            bottom, text="", font=ui_font(11), text_color=p.text_dim, anchor="w"
        )
        self.site_status.pack(side="left", fill="x", expand=True)

        ctk.CTkButton(
            bottom,
            text="测试连接",
            width=96,
            height=30,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text,
            font=ui_font(11),
            command=self._test_site,
        ).pack(side="right")

    def _build_share(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="分享链接", subtitle="发布文章时写进下载项")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.share_permanent = ToggleRow(
            card.content,
            palette=p,
            title="要求永久有效",
            hint="百度用 period=0，夸克用 expired_type=4；OneDrive 由租户策略决定",
            value=settings.share_permanent,
        )
        self.share_permanent.pack(fill="x")

        row = ctk.CTkFrame(card.content, fg_color="transparent")
        row.pack(fill="x", pady=(12, 0))

        self.share_password = self._text_field(
            row,
            label="自定义提取码（留空自动生成）",
            value=settings.share_password,
        )
        self.share_password.pack(side="left", fill="x", expand=True)

        platform_box = ctk.CTkFrame(row, fg_color="transparent")
        platform_box.pack(side="left", fill="x", expand=True, padx=(12, 0))
        ctk.CTkLabel(
            platform_box,
            text="用哪个网盘建分享",
            font=ui_font(12),
            text_color=p.text_muted,
            anchor="w",
        ).pack(fill="x")

        self.share_platform = ctk.CTkOptionMenu(
            platform_box,
            values=["跟随第一个启用的存储"] + [cls.kind for cls in available_kinds()],
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            button_color=p.border,
            button_hover_color=p.hover,
            text_color=p.text,
            dropdown_fg_color=p.surface,
            dropdown_text_color=p.text,
            dropdown_hover_color=p.hover,
            font=ui_font(12),
        )
        self.share_platform.pack(fill="x", pady=(4, 0))
        current = settings.share_platform.strip().lower()
        self.share_platform.set(current or "跟随第一个启用的存储")

    def _test_site(self) -> None:
        """后台线程探测站点，避免同步请求把界面卡住。"""
        p = self.palette
        url = self.site_url.entry.get().strip()  # type: ignore[attr-defined]
        token = self.site_token.entry.get().strip()  # type: ignore[attr-defined]

        if not url or not token:
            self.site_status.configure(text="先填站点地址和密钥", text_color=p.warn)
            return

        self.site_status.configure(text="正在连接…", text_color=p.text_muted)

        def worker() -> None:
            try:
                message = SiteClient(url, token).check()
                text, color = f"✓ {message}", p.success
            except Exception as exc:  # noqa: BLE001 - 直接把原因显示出来
                text, color = f"✗ {exc}", p.error

            def apply() -> None:
                try:
                    self.site_status.configure(text=text[:160], text_color=color)
                except tk.TclError:
                    pass

            self.after(0, apply)

        threading.Thread(target=worker, daemon=True).start()

    def _build_galleryepic(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(
            parent,
            palette=p,
            title="图站（GalleryEpic）",
            subtitle="可见浏览器 + 人工人机验证",
        )
        card.pack(fill="x", pady=(0, METRICS.gap))

        row = ctk.CTkFrame(card.content, fg_color="transparent")
        row.pack(fill="x")

        self.ge_base = self._text_field(
            row,
            label="站点地址",
            value=settings.galleryepic_base_url,
            hint="galleryepic.com 只是导航页，实际站点例如 https://galleryepic.xyz",
        )
        self.ge_base.pack(side="left", fill="x", expand=True)

        locale_box = ctk.CTkFrame(row, fg_color="transparent")
        locale_box.pack(side="left", fill="x", expand=True, padx=(12, 0))
        ctk.CTkLabel(
            locale_box,
            text="页面语言",
            font=ui_font(12),
            text_color=p.text_muted,
            anchor="w",
        ).pack(fill="x")
        self.ge_locale = ctk.CTkOptionMenu(
            locale_box,
            values=["zh", "en"],
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            button_color=p.border,
            button_hover_color=p.hover,
            text_color=p.text,
            dropdown_fg_color=p.surface,
            dropdown_text_color=p.text,
            dropdown_hover_color=p.hover,
            font=ui_font(12),
        )
        self.ge_locale.pack(fill="x", pady=(4, 0))
        self.ge_locale.set(settings.galleryepic_locale or "zh")

        numbers = ctk.CTkFrame(card.content, fg_color="transparent")
        numbers.pack(fill="x", pady=(12, 0))

        self.ge_max_pages = self._number_field(
            numbers,
            label="最多翻页",
            value=settings.galleryepic_max_pages,
            hint="0 = 翻到末页",
            low=0,
            high=200,
        )
        self.ge_max_pages.pack(side="left", fill="x", expand=True)

        self.ge_max_items = self._number_field(
            numbers,
            label="最多套数",
            value=settings.galleryepic_max_items,
            hint="每个输入行",
            low=0,
            high=1000,
        )
        self.ge_max_items.pack(side="left", fill="x", expand=True, padx=(12, 0))

        mode_box = ctk.CTkFrame(card.content, fg_color="transparent")
        mode_box.pack(fill="x", pady=(12, 0))
        ctk.CTkLabel(
            mode_box,
            text="下载方式",
            font=ui_font(12),
            text_color=p.text_muted,
            anchor="w",
        ).pack(fill="x")
        self.ge_mode = ctk.CTkOptionMenu(
            mode_box,
            values=[label for _key, label in GALLERYEPIC_MODES],
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            button_color=p.border,
            button_hover_color=p.hover,
            text_color=p.text,
            dropdown_fg_color=p.surface,
            dropdown_text_color=p.text,
            dropdown_hover_color=p.hover,
            font=ui_font(12),
        )
        self.ge_mode.pack(fill="x", pady=(4, 0))
        mode_labels = dict(GALLERYEPIC_MODES)
        self.ge_mode.set(
            mode_labels.get(
                str(settings.galleryepic_download_mode or "auto").strip().lower(),
                GALLERYEPIC_MODES[0][1],
            )
        )

        self.ge_cookie = self._text_field(
            card.content,
            label="TeraBox Cookie（可选）",
            value=settings.galleryepic_terabox_cookie,
            hint="匿名下载被拒时，从浏览器复制含 ndus 的 Cookie；只留在本机",
        )
        cookie_entry: ctk.CTkEntry = getattr(self.ge_cookie, "entry")
        cookie_entry.configure(show="●")
        self.ge_cookie.pack(fill="x", pady=(12, 0))

        self.ge_reuse = ToggleRow(
            card.content,
            palette=p,
            title="复用已解析的下载链接",
            hint="同一作品第二次运行不再要求粘贴链接",
            value=settings.galleryepic_reuse_link_cache,
        )
        self.ge_reuse.pack(fill="x", pady=(12, 0))

        cache_row = ctk.CTkFrame(card.content, fg_color="transparent")
        cache_row.pack(fill="x", pady=(4, 0))

        self.ge_skip = ToggleRow(
            cache_row,
            palette=p,
            title="跳过已下载的作品",
            hint="本地文件仍在工作目录时不再下载",
            value=settings.galleryepic_skip_downloaded,
        )
        self.ge_skip.pack(side="left", fill="x", expand=True)

        self.ge_cache_hours = self._number_field(
            cache_row,
            label="链接有效期（小时）",
            value=settings.galleryepic_link_cache_hours,
            low=1,
            high=720,
        )
        self.ge_cache_hours.pack(side="left", fill="x", expand=True, padx=(12, 0))

        Hint(
            card.content,
            text="下载页会用系统默认浏览器打开：完成人机验证后点 TeraBox / PikPak 按钮，"
            "把链接粘贴回弹出的输入框。工具不会自动绕过验证；PikPak 暂不支持自动下载。"
            "无人值守时可选用 CDN 预览图（1200×800 AVIF，非网盘原图）。",
            palette=p,
            wrap=760,
        ).pack(fill="x", pady=(8, 0))

    def _build_transfer(self, parent: tk.Misc) -> None:
        p = self.palette
        settings = self.controller.settings
        card = Card(parent, palette=p, title="传输")
        card.pack(fill="x", pady=(0, METRICS.gap))

        row = ctk.CTkFrame(card.content, fg_color="transparent")
        row.pack(fill="x")

        self.download_retries = self._number_field(
            row, label="下载重试", value=settings.download_retries, low=0, high=10
        )
        self.download_retries.pack(side="left", fill="x", expand=True)

        self.upload_retries = self._number_field(
            row, label="上传重试", value=settings.upload_retries, low=0, high=10
        )
        self.upload_retries.pack(side="left", fill="x", expand=True, padx=(12, 0))

        self.chunk_size_mb = self._number_field(
            row, label="分片大小 (MB)", value=settings.chunk_size_mb, low=1, high=64
        )
        self.chunk_size_mb.pack(side="left", fill="x", expand=True, padx=(12, 0))

        self.cleanup_after_pack = ToggleRow(
            card.content,
            palette=p,
            title="打包成功后清理中间产物",
            hint="关掉可以保留解压出来的目录，方便复核",
            value=settings.cleanup_after_pack,
        )
        self.cleanup_after_pack.pack(fill="x", pady=(12, 0))

    def _build_toolchain(self, parent: tk.Misc) -> None:
        p = self.palette
        card = Card(parent, palette=p, title="运行环境", subtitle="随包二进制自检")
        card.pack(fill="x", pady=(0, METRICS.gap))

        self.toolchain_label = ctk.CTkLabel(
            card.content,
            text="",
            font=mono_font(11),
            text_color=p.text_muted,
            anchor="w",
            justify="left",
        )
        self.toolchain_label.pack(fill="x")

        ctk.CTkButton(
            card.content,
            text="重新检测",
            width=96,
            height=30,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text,
            font=ui_font(11),
            command=self.refresh_toolchain,
        ).pack(anchor="w", pady=(8, 0))

        Hint(
            card.content,
            text="7z 必须可用（打包/解压都靠它）；ffmpeg 只在视频相关处理时需要。"
            "可用环境变量 SEVENZIP_PATH / FFMPEG_PATH 覆盖路径。",
            palette=p,
            wrap=760,
        ).pack(fill="x", pady=(6, 0))

        self.refresh_toolchain()

    # ---------------------------------------------------------------- 数据

    def refresh_toolchain(self) -> None:
        status = probe_toolchain()
        lines = [
            f"7z      {'✓ ' + str(status.sevenzip.path) if status.sevenzip else '✗ 未找到'}",
            f"ffmpeg  {'✓ ' + str(status.ffmpeg.path) if status.ffmpeg else '✗ 未找到（非必需）'}",
            f"ffprobe {'✓ ' + str(status.ffprobe.path) if status.ffprobe else '✗ 未找到（非必需）'}",
        ]
        color = self.palette.text_muted if status.ready else self.palette.error
        self.toolchain_label.configure(text="\n".join(lines), text_color=color)

    def apply_to(self, settings: AppSettings) -> None:
        """把界面上的值写回设置对象（不落盘）。"""
        self.ensure_ready()
        settings.work_dir = self.work_picker.value or settings.work_dir
        settings.output_dir = self.output_picker.value or settings.output_dir

        settings.archive_password = self.archive_password.get()
        settings.encrypt_header = self.encrypt_header.value
        settings.zstd_level = self._int_of(self.zstd_level)
        settings.lz4_level = self._int_of(self.lz4_level)

        settings.password_list = self.password_list.lines

        settings.ad_patterns = self.ad_patterns.lines or list(DEFAULT_AD_PATTERNS)
        settings.prune_empty_dirs = self.prune_empty_dirs.value

        settings.keep_dirs = self.keep_dirs.lines or list(DEFAULT_KEEP_DIRS)
        settings.fallback_category = self.fallback_category.entry.get().strip() or "其他"
        settings.rename_padding = self._int_of(self.rename_padding)
        settings.rename_before_flatten = self.rename_before_flatten.value

        settings.download_retries = self._int_of(self.download_retries)
        settings.upload_retries = self._int_of(self.upload_retries)
        settings.chunk_size_mb = self._int_of(self.chunk_size_mb)
        settings.cleanup_after_pack = self.cleanup_after_pack.value

        settings.avif_enabled = self.avif_enabled.value
        settings.avif_max_size = self._int_of(self.avif_max_size)
        settings.avif_crf = self._int_of(self.avif_crf)
        settings.avif_speed = self._int_of(self.avif_speed)
        settings.avif_workers = self._int_of(self.avif_workers)

        settings.site_enabled = self.site_enabled.value
        settings.site_base_url = self.site_url.entry.get().strip()
        settings.site_token = self.site_token.entry.get().strip()
        settings.site_default_category = self.site_category.entry.get().strip() or "综合"
        settings.site_upload_workers = self._int_of(self.site_workers)
        settings.site_auto_publish = self.site_auto_publish.value
        settings.site_nsfw = self.site_nsfw.value
        settings.site_title_template = self.site_title_template.entry.get().strip()
        settings.site_content_template = self.site_content.lines and "\n".join(
            self.site_content.lines
        ) or ""

        settings.share_permanent = self.share_permanent.value
        settings.share_password = self.share_password.entry.get().strip()
        platform = self.share_platform.get()
        settings.share_platform = "" if platform == "跟随第一个启用的存储" else platform

        settings.galleryepic_base_url = (
            self.ge_base.entry.get().strip() or "https://galleryepic.xyz"
        )
        settings.galleryepic_locale = self.ge_locale.get().strip() or "zh"
        settings.galleryepic_max_pages = self._int_of(self.ge_max_pages)
        settings.galleryepic_max_items = self._int_of(self.ge_max_items)
        mode_keys = {label: key for key, label in GALLERYEPIC_MODES}
        settings.galleryepic_download_mode = mode_keys.get(self.ge_mode.get(), "auto")
        settings.galleryepic_terabox_cookie = self.ge_cookie.entry.get().strip()
        settings.galleryepic_reuse_link_cache = self.ge_reuse.value
        settings.galleryepic_skip_downloaded = self.ge_skip.value
        settings.galleryepic_link_cache_hours = self._int_of(self.ge_cache_hours)

    @staticmethod
    def _int_of(box: ctk.CTkFrame) -> int:
        entry: ctk.CTkEntry = getattr(box, "entry")
        low, high, default = getattr(box, "_bounds")
        return _parse_int(entry.get(), default, low, high)

    @staticmethod
    def _set_int(box: ctk.CTkFrame, value: int) -> None:
        entry: ctk.CTkEntry = getattr(box, "entry")
        entry.delete(0, "end")
        entry.insert(0, str(value))

    def set_paths(
        self,
        *,
        work_dir: str | None = None,
        output_dir: str | None = None,
        archive_password: str | None = None,
    ) -> None:
        """外部（流水线页）改了目录或密码时，把控件同步过来。

        否则下一次 apply_to() 会用这里的旧值把它们覆盖回去。
        """
        if work_dir is not None:
            self.work_picker.set(work_dir)
        if output_dir is not None:
            self.output_picker.set(output_dir)
        if archive_password is not None:
            self.archive_password.delete(0, "end")
            self.archive_password.insert(0, archive_password)

    def _on_save(self) -> None:
        self.controller.save_settings()
        self.refresh_toolchain()
        self.controller.log("设置已保存", "success")

    def _on_reset(self) -> None:
        """恢复默认只重置本页可编辑项，不动网盘凭据。"""
        self.ensure_ready()
        defaults = AppSettings()
        self.work_picker.set(defaults.work_dir)
        self.output_picker.set(defaults.output_dir)

        self.archive_password.delete(0, "end")
        self.encrypt_header.set(defaults.encrypt_header)
        self.zstd_level.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.zstd_level.entry.insert(0, str(defaults.zstd_level))  # type: ignore[attr-defined]
        self.lz4_level.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.lz4_level.entry.insert(0, str(defaults.lz4_level))  # type: ignore[attr-defined]

        self.password_list.set("")
        self.ad_patterns.set("\n".join(defaults.ad_patterns))
        self.prune_empty_dirs.set(defaults.prune_empty_dirs)
        self.keep_dirs.set("\n".join(defaults.keep_dirs))
        self.fallback_category.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.fallback_category.entry.insert(0, defaults.fallback_category)  # type: ignore[attr-defined]
        self.rename_padding.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.rename_padding.entry.insert(0, str(defaults.rename_padding))  # type: ignore[attr-defined]
        self.rename_before_flatten.set(defaults.rename_before_flatten)
        self.download_retries.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.download_retries.entry.insert(0, str(defaults.download_retries))  # type: ignore[attr-defined]
        self.upload_retries.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.upload_retries.entry.insert(0, str(defaults.upload_retries))  # type: ignore[attr-defined]
        self.chunk_size_mb.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.chunk_size_mb.entry.insert(0, str(defaults.chunk_size_mb))  # type: ignore[attr-defined]
        self.cleanup_after_pack.set(defaults.cleanup_after_pack)

        self.ge_base.entry.delete(0, "end")  # type: ignore[attr-defined]
        self.ge_base.entry.insert(0, defaults.galleryepic_base_url)  # type: ignore[attr-defined]
        self.ge_locale.set(defaults.galleryepic_locale)
        self._set_int(self.ge_max_pages, defaults.galleryepic_max_pages)
        self._set_int(self.ge_max_items, defaults.galleryepic_max_items)
        self._set_int(self.ge_cache_hours, defaults.galleryepic_link_cache_hours)
        self.ge_mode.set(dict(GALLERYEPIC_MODES)["auto"])
        self.ge_reuse.set(defaults.galleryepic_reuse_link_cache)
        self.ge_skip.set(defaults.galleryepic_skip_downloaded)
        # TeraBox Cookie 属于凭据，和网盘密钥一样不在“恢复默认”里清空

        self.controller.log("已恢复本页默认值，记得点保存", "warn")
