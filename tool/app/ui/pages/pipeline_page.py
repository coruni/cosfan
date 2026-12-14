"""流水线页：输入源 → 跑一条龙 → 看进度与日志。"""

from __future__ import annotations

import tkinter as tk
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING

import customtkinter as ctk

from ...core.config import ARCHIVE_EXTENSIONS
from ...core.process import human_size
from ...pipeline.runner import STAGES
from ...site.client import SiteClient
from ..theme import METRICS, mono_font, ui_font
from ..widgets import Card, Hint, LogView, PathPicker, StageRow

if TYPE_CHECKING:
    from ..app import AppController


#: 每个来源可手填的实体资料（名称之外）
PROFILE_FIELDS: list[tuple[str, str]] = [
    ("coser_avatar", "Coser 头像"),
    ("coser_background", "Coser 背景"),
    ("coser_description", "Coser 简介"),
    ("character_description", "角色简介"),
    ("character_avatar", "角色头像"),
    ("character_background", "角色背景"),
]

#: 名称字段：(键, 显示名)
NAME_FIELDS: list[tuple[str, str]] = [
    ("coser", "Coser"),
    ("work", "作品"),
    ("character", "角色"),
]


class MetaRow(ctk.CTkFrame):
    """一个输入源的手动资料：名称下拉 + 可选头像/背景/简介。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        palette,
        source: str,
        on_enrich: Callable[["MetaRow", str], None] | None = None,
    ) -> None:
        super().__init__(master, fg_color="transparent")
        self.palette = palette
        self.source = source
        self._on_enrich = on_enrich

        head = ctk.CTkFrame(self, fg_color="transparent")
        head.pack(fill="x")

        label = source if len(source) <= 64 else f"{source[:60]}…"
        ctk.CTkLabel(
            head,
            text=label,
            font=ui_font(11),
            text_color=palette.text_muted,
            anchor="w",
        ).pack(side="left", fill="x", expand=True)

        self.toggle = ctk.CTkButton(
            head,
            text="更多资料",
            width=72,
            height=24,
            corner_radius=METRICS.radius_sm,
            fg_color="transparent",
            hover_color=palette.hover,
            text_color=palette.text_dim,
            font=ui_font(10),
            command=self._toggle_profile,
        )
        self.toggle.pack(side="right")

        names = ctk.CTkFrame(self, fg_color="transparent")
        names.pack(fill="x", pady=(4, 0))
        for index, (key, title) in enumerate(NAME_FIELDS):
            names.grid_columnconfigure(index, weight=1)
            cell = ctk.CTkFrame(names, fg_color="transparent")
            cell.grid(row=0, column=index, sticky="ew", padx=(0, 6 if index < 2 else 0))
            ctk.CTkLabel(
                cell, text=title, font=ui_font(10), text_color=palette.text_dim, anchor="w"
            ).pack(fill="x")
            combo = ctk.CTkComboBox(
                cell,
                values=[""],
                height=30,
                corner_radius=METRICS.radius_sm,
                fg_color=palette.surface_alt,
                border_color=palette.border,
                button_color=palette.surface_alt,
                button_hover_color=palette.hover,
                dropdown_fg_color=palette.surface,
                dropdown_hover_color=palette.hover,
                text_color=palette.text,
                font=ui_font(11),
                state="normal",
            )
            combo.pack(fill="x", pady=(2, 0))
            setattr(self, f"combo_{key}", combo)

        actions = ctk.CTkFrame(self, fg_color="transparent")
        actions.pack(fill="x", pady=(4, 0))
        for target, text in (("coser", "补全 Coser"), ("character", "补全角色")):
            ctk.CTkButton(
                actions,
                text=text,
                width=88,
                height=24,
                corner_radius=METRICS.radius_sm,
                fg_color=palette.surface_alt,
                hover_color=palette.hover,
                text_color=palette.text_dim,
                font=ui_font(10),
                command=lambda value=target: self._enrich(value),
            ).pack(side="left", padx=(0, 6))

        self.profile_frame = ctk.CTkFrame(self, fg_color="transparent")
        for index, (key, title) in enumerate(PROFILE_FIELDS):
            self.profile_frame.grid_columnconfigure(index % 2, weight=1)
            cell = ctk.CTkFrame(self.profile_frame, fg_color="transparent")
            cell.grid(
                row=index // 2,
                column=index % 2,
                sticky="ew",
                padx=(0, 6 if index % 2 == 0 else 0),
                pady=(6, 0),
            )
            ctk.CTkLabel(
                cell, text=title, font=ui_font(10), text_color=palette.text_dim, anchor="w"
            ).pack(fill="x")
            entry = ctk.CTkEntry(
                cell,
                height=30,
                corner_radius=METRICS.radius_sm,
                fg_color=palette.surface_alt,
                border_color=palette.border,
                text_color=palette.text,
                placeholder_text="可选",
                placeholder_text_color=palette.text_dim,
                font=ui_font(11),
            )
            entry.pack(fill="x", pady=(2, 0))
            setattr(self, f"profile_{key}", entry)

        self._profile_shown = False

    # ---------------------------------------------------------------- 交互

    def _toggle_profile(self) -> None:
        self._profile_shown = not self._profile_shown
        if self._profile_shown:
            self.profile_frame.pack(fill="x", pady=(2, 0))
            self.toggle.configure(text="收起资料")
        else:
            self.profile_frame.pack_forget()
            self.toggle.configure(text="更多资料")

    def _enrich(self, target: str) -> None:
        if self._on_enrich is not None:
            self._on_enrich(self, target)

    def name_of(self, key: str) -> str:
        return getattr(self, f"combo_{key}").get().strip()

    def set_name(self, key: str, value: str) -> None:
        if value:
            getattr(self, f"combo_{key}").set(value)

    def expand_profile(self) -> None:
        """展开资料区，补全后让用户直接看到填入的内容。"""
        if not self._profile_shown:
            self._toggle_profile()

    def set_profile(self, key: str, value: str) -> None:
        if not value:
            return
        entry = getattr(self, f"profile_{key}")
        entry.delete(0, "end")
        entry.insert(0, value)

    def set_suggestions(self, cosers: list[str], works: list[str], characters: list[str]) -> None:
        self.combo_coser.configure(values=cosers or [""])
        self.combo_work.configure(values=works or [""])
        self.combo_character.configure(values=characters or [""])

    def collect(self) -> dict[str, str]:
        data: dict[str, str] = {}
        for key, _ in NAME_FIELDS:
            data[key] = getattr(self, f"combo_{key}").get().strip()
        for key, _ in PROFILE_FIELDS:
            data[key] = getattr(self, f"profile_{key}").get().strip()
        return data


class PipelinePage(ctk.CTkFrame):
    """主页面。"""

    def __init__(self, master: tk.Misc, controller: AppController) -> None:
        palette = controller.palette
        super().__init__(master, fg_color=palette.bg)
        self.controller = controller
        self.palette = palette
        self.stage_rows: dict[str, StageRow] = {}
        self.meta_rows: dict[str, MetaRow] = {}
        self._meta_sync_after: str | None = None
        self._suggestions: tuple[list[str], list[str], list[str]] = ([], [], [])

        self._build()

    # ---------------------------------------------------------------- 构建

    def _build(self) -> None:
        self.grid_columnconfigure(0, weight=0, minsize=420)
        self.grid_columnconfigure(1, weight=1)
        self.grid_rowconfigure(0, weight=1)

        self._build_left()
        self._build_right()

    def _build_left(self) -> None:
        p = self.palette
        left = ctk.CTkScrollableFrame(self, fg_color="transparent")
        left.grid(row=0, column=0, sticky="nsew", padx=(0, METRICS.gap))

        # --- 输入源
        source_card = Card(left, palette=p, title="输入源", subtitle="每行一条")
        source_card.pack(fill="x", pady=(0, METRICS.gap))

        kind_row = ctk.CTkFrame(source_card.content, fg_color="transparent")
        kind_row.pack(fill="x", pady=(0, 8))

        ctk.CTkLabel(
            kind_row, text="类型", font=ui_font(12), text_color=p.text_muted, width=44, anchor="w"
        ).pack(side="left")

        self.source_kind = ctk.CTkOptionMenu(
            kind_row,
            values=["本地文件 / 目录", "百度分享链接"],
            width=200,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            button_color=p.surface_alt,
            button_hover_color=p.hover,
            dropdown_fg_color=p.surface,
            dropdown_hover_color=p.hover,
            text_color=p.text,
            font=ui_font(12),
        )
        self.source_kind.pack(side="left")

        self.sources = ctk.CTkTextbox(
            source_card.content,
            height=120,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_width=1,
            border_color=p.border,
            text_color=p.text,
            font=mono_font(11),
        )
        self.sources.pack(fill="x")

        Hint(
            source_card.content,
            text="本地：粘贴目录或压缩包路径｜分享链接：粘 https://pan.baidu.com/s/xxxx 并填提取码",
            palette=p,
            wrap=360,
        ).pack(fill="x", pady=(6, 0))

        # --- 提取码
        code_row = ctk.CTkFrame(source_card.content, fg_color="transparent")
        code_row.pack(fill="x", pady=(10, 0))
        ctk.CTkLabel(
            code_row, text="提取码", font=ui_font(12), text_color=p.text_muted, width=44, anchor="w"
        ).pack(side="left")
        self.share_password = ctk.CTkEntry(
            code_row,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            placeholder_text="可选，如 8k2p",
            placeholder_text_color=p.text_dim,
            font=ui_font(12),
        )
        self.share_password.pack(side="left", fill="x", expand=True)

        # --- 站点资料（按输入源手动填写）
        meta_card = Card(left, palette=p, title="站点资料（可选）", subtitle="查询后按来源填写")
        meta_card.pack(fill="x", pady=(0, METRICS.gap))

        query_row = ctk.CTkFrame(meta_card.content, fg_color="transparent")
        query_row.pack(fill="x")

        self.site_query = ctk.CTkEntry(
            query_row,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            placeholder_text="关键词；留空加载全部",
            placeholder_text_color=p.text_dim,
            font=ui_font(12),
        )
        self.site_query.pack(side="left", fill="x", expand=True)
        try:
            self.site_query.bind("<Return>", lambda _event: self._lookup_site())
        except Exception:  # noqa: BLE001 - 个别 Tk 构建不支持
            pass

        self.lookup_button = ctk.CTkButton(
            query_row,
            text="从站点查询",
            width=92,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text,
            font=ui_font(11),
            command=self._lookup_site,
        )
        self.lookup_button.pack(side="left", padx=(8, 0))

        self.lookup_status = ctk.CTkLabel(
            meta_card.content,
            text="未查询站点",
            font=ui_font(10),
            text_color=p.text_dim,
            anchor="w",
        )
        self.lookup_status.pack(fill="x", pady=(6, 0))

        Hint(
            meta_card.content,
            text="名称留空则按资源名自动解析；Coser 可能来自 X 等站外来源，直接输入即可。可点「补全 Coser / 补全角色」从 X、Bangumi、AniList 拉取头像/背景/简介。",
            palette=p,
            wrap=360,
        ).pack(fill="x", pady=(2, 0))

        self.meta_host = ctk.CTkFrame(meta_card.content, fg_color="transparent")
        self.meta_host.pack(fill="x", pady=(4, 0))

        self.meta_empty = Hint(
            meta_card.content,
            text="填写输入源后，这里会按来源生成填写行。",
            palette=p,
            wrap=360,
        )
        self.meta_empty.pack(fill="x")

        # --- 输出
        out_card = Card(left, palette=p, title="输出")
        out_card.pack(fill="x", pady=(0, METRICS.gap))

        self.work_picker = PathPicker(
            out_card.content,
            palette=p,
            label="工作目录（下载 / 解压临时区）",
            value=self.controller.settings.work_dir,
            mode="directory",
        )
        self.work_picker.pack(fill="x")

        self.output_picker = PathPicker(
            out_card.content,
            palette=p,
            label="成品目录（.7z.lz4 输出）",
            value=self.controller.settings.output_dir,
            mode="directory",
        )
        self.output_picker.pack(fill="x", pady=(10, 0))

        self.password_field = ctk.CTkEntry(
            out_card.content,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            placeholder_text="打包密码（留空则不加密）",
            placeholder_text_color=p.text_dim,
            show="●",
            font=ui_font(12),
        )
        ctk.CTkLabel(
            out_card.content, text="打包密码", font=ui_font(12), text_color=p.text_muted, anchor="w"
        ).pack(fill="x", pady=(10, 2))
        self.password_field.pack(fill="x")
        if self.controller.settings.archive_password:
            self.password_field.insert(0, self.controller.settings.archive_password)

        Hint(
            out_card.content,
            text="密码加在 7z 内层；外层 lz4 是标准帧、不含加密",
            palette=p,
            wrap=360,
        ).pack(fill="x", pady=(4, 0))

        # --- 操作按钮
        actions = ctk.CTkFrame(left, fg_color="transparent")
        actions.pack(fill="x")

        self.start_button = ctk.CTkButton(
            actions,
            text="开始处理",
            height=40,
            corner_radius=METRICS.radius_sm,
            fg_color=p.accent,
            hover_color=p.accent_hover,
            text_color="#ffffff",
            font=ui_font(13, "bold"),
            command=self._on_start,
        )
        self.start_button.pack(side="left", fill="x", expand=True)

        self.cancel_button = ctk.CTkButton(
            actions,
            text="取消",
            width=80,
            height=40,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text_muted,
            font=ui_font(13),
            state="disabled",
            command=self._on_cancel,
        )
        self.cancel_button.pack(side="left", padx=(8, 0))

        # 输入源变化后延迟同步填写行，避免每敲一个字就重建控件
        try:
            self.sources.bind("<KeyRelease>", lambda _event: self._schedule_meta_sync())
        except Exception:  # noqa: BLE001 - 个别 Tk 构建不支持代理 bind
            pass
        self._sync_meta_rows()

    def _build_right(self) -> None:
        p = self.palette
        right = ctk.CTkFrame(self, fg_color="transparent")
        right.grid(row=0, column=1, sticky="nsew")
        right.grid_columnconfigure(0, weight=1)
        right.grid_rowconfigure(2, weight=1)

        # --- 阶段面板
        stage_card = Card(right, palette=p, title="处理流程", subtitle=f"{len(STAGES)} 个阶段")
        stage_card.grid(row=0, column=0, sticky="ew")

        grid = ctk.CTkFrame(stage_card.content, fg_color="transparent")
        grid.pack(fill="x")
        grid.grid_columnconfigure(0, weight=1)
        grid.grid_columnconfigure(1, weight=1)

        for index, (key, label) in enumerate(STAGES):
            row = StageRow(grid, palette=p, index=index + 1, label=label)
            row.grid(row=index // 2, column=index % 2, sticky="ew", padx=(0, 8), pady=1)
            self.stage_rows[key] = row

        # --- 进度
        progress_card = Card(right, palette=p)
        progress_card.grid(row=1, column=0, sticky="ew", pady=(METRICS.gap, 0))

        top = ctk.CTkFrame(progress_card.content, fg_color="transparent")
        top.pack(fill="x")

        self.progress_label = ctk.CTkLabel(
            top, text="就绪", font=ui_font(12), text_color=p.text_muted, anchor="w"
        )
        self.progress_label.pack(side="left")

        self.percent_label = ctk.CTkLabel(
            top, text="0%", font=mono_font(11), text_color=p.text_dim, anchor="e"
        )
        self.percent_label.pack(side="right")

        self.progress = ctk.CTkProgressBar(
            progress_card.content,
            height=8,
            corner_radius=4,
            fg_color=p.surface_alt,
            progress_color=p.accent,
        )
        self.progress.pack(fill="x", pady=(8, 0))
        self.progress.set(0)

        # --- 日志
        log_card = Card(right, palette=p, title="运行日志")
        log_card.grid(row=2, column=0, sticky="nsew", pady=(METRICS.gap, 0))
        self.log_view = LogView(log_card.content, palette=p)
        self.log_view.pack(fill="both", expand=True)

    # ---------------------------------------------------------------- 交互

    @property
    def source_kind_key(self) -> str:
        return "baidu_share" if self.source_kind.get() == "百度分享链接" else "local"

    def collect_sources(self) -> list[str]:
        return [line.strip() for line in self.sources.get("1.0", "end").splitlines() if line.strip()]

    # ---------------------------------------------------------------- 站点资料

    def _schedule_meta_sync(self) -> None:
        """输入源停止变化 500ms 后再同步填写行。"""
        if self._meta_sync_after is not None:
            try:
                self.after_cancel(self._meta_sync_after)
            except Exception:  # noqa: BLE001 - 控件可能已销毁
                pass
        self._meta_sync_after = self.after(500, self._sync_meta_now)

    def _sync_meta_now(self) -> None:
        self._meta_sync_after = None
        self._sync_meta_rows()

    def _sync_meta_rows(self) -> None:
        """按输入源增删填写行；已有来源保留用户已填内容。"""
        sources = self.collect_sources()
        for key in list(self.meta_rows):
            if key not in sources:
                self.meta_rows.pop(key).destroy()

        for source in sources:
            if source in self.meta_rows:
                continue
            row = MetaRow(
                self.meta_host,
                palette=self.palette,
                source=source,
                on_enrich=self._enrich_row,
            )
            row.set_suggestions(*self._suggestions)
            self.meta_rows[source] = row

        # 按输入源顺序重排
        for row in self.meta_rows.values():
            row.pack_forget()
        for source in sources:
            self.meta_rows[source].pack(fill="x", pady=(4, 6))

        if sources:
            self.meta_empty.pack_forget()
        elif not self.meta_empty.winfo_ismapped():
            self.meta_empty.pack(fill="x")

    def collect_overrides(self) -> dict[str, dict[str, str]]:
        return {source: row.collect() for source, row in self.meta_rows.items()}

    def _site_configured(self) -> bool:
        settings = self.controller.settings
        return bool(
            settings.site_enabled
            and settings.site_base_url.strip()
            and settings.site_token.strip()
        )

    def _lookup_site(self) -> None:
        if not self._site_configured():
            self.controller.log("请先在设置页填写站点地址与入库密钥", "warn")
            self.lookup_status.configure(text="未配置站点")
            return

        settings = self.controller.settings
        query = self.site_query.get().strip()
        self.lookup_button.configure(state="disabled", text="查询中…")
        self.lookup_status.configure(text="查询中…")

        def task() -> dict:
            return SiteClient(settings.site_base_url, settings.site_token).lookup(query)

        self.controller.run_async(task, self._on_lookup_done)

    def _on_lookup_done(self, result, error: Exception | None) -> None:
        # 查询回来时页面可能已被主题切换销毁
        if not self.winfo_exists():
            return
        self.lookup_button.configure(state="normal", text="从站点查询")
        if error is not None:
            self.lookup_status.configure(text="查询失败")
            self.controller.log(f"站点查询失败: {error}", "error")
            return

        cosers = [
            str(item.get("name") or "")
            for item in (result or {}).get("cosers", [])
            if item.get("name")
        ]
        works = [
            str(item.get("name") or "")
            for item in (result or {}).get("works", [])
            if item.get("name")
        ]
        characters = [
            str(item.get("name") or "")
            for item in (result or {}).get("characters", [])
            if item.get("name")
        ]

        self._suggestions = (cosers, works, characters)
        for row in self.meta_rows.values():
            row.set_suggestions(*self._suggestions)
        self.lookup_status.configure(
            text=f"Coser {len(cosers)} / 作品 {len(works)} / 角色 {len(characters)}"
        )
        self.controller.log(
            f"站点资料：Coser {len(cosers)}、作品 {len(works)}、角色 {len(characters)}",
            "info",
        )

    # ---------------------------------------------------------------- 自动补全

    def _row_alive(self, row: MetaRow) -> bool:
        try:
            return bool(row.winfo_exists())
        except Exception:  # noqa: BLE001 - 控件可能已销毁
            return False

    def _enrich_row(self, row: MetaRow, target: str) -> None:
        if not self._site_configured():
            self.controller.log("请先在设置页填写站点地址与入库密钥", "warn")
            return

        settings = self.controller.settings
        client = SiteClient(settings.site_base_url, settings.site_token)

        if target == "coser":
            name = row.name_of("coser")
            if not name:
                self.controller.log("先填写 Coser 名称（或粘贴 X 链接）再补全", "warn")
                return
            self.controller.log(f"正在补全 Coser「{name}」…", "info")
            self.controller.run_async(
                lambda: client.enrich_coser(name),
                lambda result, error: self._apply_coser(row, name, result, error),
            )
            return

        work = row.name_of("work")
        character = row.name_of("character")
        if not work or not character:
            self.controller.log("补全角色需要先填写作品名和角色名", "warn")
            return
        self.controller.log(f"正在补全角色「{work} / {character}」…", "info")
        self.controller.run_async(
            lambda: client.enrich_character(work, character),
            lambda result, error: self._apply_character(row, result, error),
        )

    def _apply_coser(self, row: MetaRow, requested: str, result, error) -> None:
        if not self._row_alive(row):
            return
        if error is not None:
            self.controller.log(f"Coser 补全失败: {error}", "error")
            return

        data = result or {}
        row.expand_profile()
        row.set_profile("coser_avatar", str(data.get("avatar") or ""))
        row.set_profile("coser_background", str(data.get("background") or ""))
        row.set_profile("coser_description", str(data.get("description") or ""))

        canonical = str(data.get("name") or "").strip()
        current = row.name_of("coser")
        # 输入的是 @handle / 链接时，换成资料里的显示名；手填的名字不动
        if canonical and (not current or current.startswith(("@", "http"))):
            row.set_name("coser", canonical)

        handle = str(data.get("handle") or "")
        source = str(data.get("source") or "X")
        suffix = f"@{handle} · {source}" if handle else source
        self.controller.log(f"Coser 资料已补全：{canonical or requested}（{suffix}）", "success")

    def _apply_character(self, row: MetaRow, result, error) -> None:
        if not self._row_alive(row):
            return
        if error is not None:
            self.controller.log(f"角色补全失败: {error}", "error")
            return

        data = result or {}
        row.expand_profile()
        row.set_profile("character_description", str(data.get("description") or ""))
        row.set_profile("character_avatar", str(data.get("avatar") or ""))
        row.set_profile("character_background", str(data.get("background") or ""))

        name = str(data.get("name") or "").strip()
        source = str(data.get("source") or "Bangumi/AniList")
        self.controller.log(f"角色资料已补全：{name or '—'}（{source}）", "success")

    def _on_start(self) -> None:
        sources = self.collect_sources()
        if not sources:
            self.controller.log("请先填写输入源（目录 / 压缩包 / 分享链接）", "warn")
            return

        # 本地模式做个存在性预检，避免跑起来才发现路径错
        if self.source_kind_key == "local":
            missing = [s for s in sources if not Path(s).expanduser().exists()]
            if missing:
                self.controller.log(f"以下路径不存在：{', '.join(missing[:3])}", "error")
                return

        # 把界面上的目录/密码同步回设置（同时回写设置页，避免被旧值覆盖）
        self.controller.apply_common_settings(
            work_dir=self.work_picker.value,
            output_dir=self.output_picker.value,
            archive_password=self.password_field.get(),
        )

        # 开始前强制同步一次，确保手填行与输入源一一对应
        self._sync_meta_rows()

        self._reset_stages()
        self.progress.set(0)
        self.percent_label.configure(text="0%")

        started = self.controller.start_job(
            sources=sources,
            source_kind=self.source_kind_key,
            share_password=self.share_password.get().strip(),
            overrides=self.collect_overrides(),
        )
        # 只有在真的跑起来了才锁按钮，否则一旦启动被拒就再也点不动了
        self._set_running(started)
        if started:
            self.progress_label.configure(text="启动中…")

    def _on_cancel(self) -> None:
        self.controller.cancel_job()
        self.controller.log("已请求取消，等待当前步骤结束…", "warn")

    def _set_running(self, running: bool) -> None:
        self.start_button.configure(state="disabled" if running else "normal")
        self.cancel_button.configure(state="normal" if running else "disabled")

    def _reset_stages(self) -> None:
        for row in self.stage_rows.values():
            row.update_state("idle", "")

    # ---------------------------------------------------------------- 供 controller 调用

    def on_stage_start(self, stage: str, label: str) -> None:
        row = self.stage_rows.get(stage)
        if row:
            row.update_state("running", "进行中…")
        self.progress_label.configure(text=f"{label}…")
        self.progress.set(0)

    def on_stage_end(self, stage: str, ok: bool, detail: str, status: str = "") -> None:
        row = self.stage_rows.get(stage)
        if row:
            row.update_state(status or ("ok" if ok else "fail"), detail)

    def on_progress(self, percent: int, stage: str = "", detail: str = "") -> None:
        self.progress.set(max(0, min(percent, 100)) / 100)
        self.percent_label.configure(text=f"{percent}%")
        if detail:
            label = dict(STAGES).get(stage, stage)
            self.progress_label.configure(text=f"{label}：{detail}")

    def on_log(self, message: str, level: str = "info") -> None:
        self.log_view.append(message, level)

    def on_log_many(self, items: list[tuple[str, str]]) -> None:
        """一次刷一批，避免高频日志把界面拖死。"""
        self.log_view.append_many(items)

    def on_done(self, ok: bool, summary: str) -> None:
        self._set_running(False)
        self.progress_label.configure(text=summary or ("完成" if ok else "失败"))
        if ok:
            self.progress.set(1)
            self.percent_label.configure(text="100%")

    def clear_log(self) -> None:
        self.log_view.clear()
