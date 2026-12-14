"""流水线页：输入源 → 跑一条龙 → 看进度与日志。"""

from __future__ import annotations

import tkinter as tk
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING

import customtkinter as ctk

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

#: 输入源类型：(内部 key, 界面标签)
SOURCE_KIND_OPTIONS: list[tuple[str, str]] = [
    ("local", "本地文件 / 目录"),
    ("baidu_share", "百度分享链接"),
    ("galleryepic", "GalleryEpic 图站"),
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
        on_pick: Callable[["MetaRow", str, str], None] | None = None,
    ) -> None:
        super().__init__(master, fg_color="transparent")
        self.palette = palette
        self.source = source
        self._on_enrich = on_enrich
        self._on_pick = on_pick
        self._values: dict[str, list[str]] = {"coser": [], "work": [], "character": []}
        self._enrich_buttons: dict[str, ctk.CTkButton] = {}
        self._enrich_text: dict[str, str] = {}

        head = ctk.CTkFrame(self, fg_color="transparent")
        head.pack(fill="x")

        self._label = ctk.CTkLabel(
            head,
            text=source if len(source) <= 64 else f"{source[:60]}…",
            font=ui_font(11),
            text_color=palette.text_muted,
            anchor="w",
        )
        self._label.pack(side="left", fill="x", expand=True)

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
                command=lambda value, name=key: self._picked(name, value),
            )
            combo.pack(fill="x", pady=(2, 0))
            setattr(self, f"combo_{key}", combo)
            key_handler = lambda _event, name=key: self._filter_combo(name)
            focus_handler = lambda _event, name=key: self._reset_combo(name)
            try:
                combo.bind("<KeyRelease>", key_handler)
                combo.bind("<FocusIn>", focus_handler)
            except Exception:  # noqa: BLE001 - 个别 Tk 构建不支持代理 bind
                inner = getattr(combo, "_entry", None)
                if inner is not None:
                    inner.bind("<KeyRelease>", key_handler)
                    inner.bind("<FocusIn>", focus_handler)

        actions = ctk.CTkFrame(self, fg_color="transparent")
        actions.pack(fill="x", pady=(4, 0))
        for target, text in (("coser", "补全 Coser"), ("character", "补全角色")):
            button = ctk.CTkButton(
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
            )
            button.pack(side="left", padx=(0, 6))
            self._enrich_buttons[target] = button
            self._enrich_text[target] = text

        self.status = ctk.CTkLabel(
            self,
            text="",
            font=ui_font(10),
            text_color=palette.text_dim,
            anchor="w",
        )
        # 始终占位，保证补全状态显示在资料区上方，且不会因 pack 时序跑到下面
        self.status.pack(fill="x", pady=(2, 0))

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

    def _picked(self, key: str, value: str = "") -> None:
        """下拉选中后通知页面：用站点资料自动回填头像/背景/简介。"""
        if self._on_pick is not None:
            self._on_pick(self, key, value)

    # ---------------------------------------------------------------- 名称下拉

    def _filter_combo(self, key: str) -> None:
        combo = getattr(self, f"combo_{key}")
        values = self._values.get(key) or []
        query = combo.get().strip().lower()
        matched = [value for value in values if not query or query in value.lower()]
        combo.configure(values=matched or [""])

    def _reset_combo(self, key: str) -> None:
        combo = getattr(self, f"combo_{key}")
        combo.configure(values=self._values.get(key) or [""])

    # ---------------------------------------------------------------- 状态

    def set_busy(self, target: str, busy: bool) -> None:
        for key, button in self._enrich_buttons.items():
            button.configure(state="disabled" if busy else "normal")
            button.configure(
                text="补全中…" if busy and key == target else self._enrich_text[key]
            )

    def set_status(self, text: str, kind: str = "dim") -> None:
        colors = {"success": self.palette.success, "error": self.palette.error}
        self.status.configure(
            text=text, text_color=colors.get(kind, self.palette.text_dim)
        )

    def update_source(self, source: str) -> None:
        """来源行被编辑时只改标签，保留已填的名称与资料。"""
        self.source = source
        self._label.configure(
            text=source if len(source) <= 64 else f"{source[:60]}…"
        )

    def restore(self, data: dict) -> None:
        for key, _ in NAME_FIELDS:
            self.set_name(key, str(data.get(key, "")))
        has_profile = False
        for key, _ in PROFILE_FIELDS:
            value = str(data.get(key, ""))
            if value:
                has_profile = True
                self.set_profile(key, value)
        if has_profile:
            self.expand_profile()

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
        self._values = {
            "coser": list(cosers),
            "work": list(works),
            "character": list(characters),
        }
        for key, _ in NAME_FIELDS:
            self._filter_combo(key)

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
        #: 站点查询返回的资料，按名称索引；下拉选中时直接回填
        self._coser_profiles: dict[str, dict] = {}
        self._character_profiles: dict[str, list[dict]] = {}

        self._build()
        # 换主题重建页面后，把之前填的内容放回去
        self.restore_state(controller.pipeline_state)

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
            values=[label for _key, label in SOURCE_KIND_OPTIONS],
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
            text="本地：目录或压缩包路径｜分享链接：https://pan.baidu.com/s/xxxx + 提取码"
            "｜图站：详情/coser/列表页链接或数字 ID（系统浏览器过验证后粘贴网盘链接）",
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
        sync_handler = lambda _event: self._schedule_meta_sync()
        try:
            self.sources.bind("<KeyRelease>", sync_handler)
        except Exception:  # noqa: BLE001 - 个别 Tk 构建不支持代理 bind
            inner = getattr(self.sources, "_textbox", None)
            if inner is not None:
                inner.bind("<KeyRelease>", sync_handler)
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
        labels = {label: key for key, label in SOURCE_KIND_OPTIONS}
        return labels.get(self.source_kind.get(), "local")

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
        """按输入源增删填写行。

        来源原文完全相同 → 直接复用；同一位置的行被改成另一个路径时，
        只改标签、不重建控件，避免用户刚填的头像/简介被清空。
        """
        sources = list(dict.fromkeys(self.collect_sources()))
        old_rows = list(self.meta_rows.values())
        used: set[int] = set()
        new_rows: dict[str, MetaRow] = {}

        for index, source in enumerate(sources):
            row = self.meta_rows.get(source)
            if row is not None and id(row) not in used:
                new_rows[source] = row
                used.add(id(row))
                continue

            # 同位置替换：把旧行改名后继续用，保留已填资料
            if index < len(old_rows):
                candidate = old_rows[index]
                if id(candidate) not in used and candidate.source not in sources:
                    candidate.update_source(source)
                    new_rows[source] = candidate
                    used.add(id(candidate))
                    continue

            row = MetaRow(
                self.meta_host,
                palette=self.palette,
                source=source,
                on_enrich=self._enrich_row,
                on_pick=self._picked_profile,
            )
            row.set_suggestions(*self._suggestions)
            new_rows[source] = row
            used.add(id(row))

        for row in old_rows:
            if id(row) not in used:
                row.destroy()
        self.meta_rows = new_rows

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

    # ---------------------------------------------------------------- 状态保存

    def capture_state(self) -> dict:
        """换主题销毁页面前，把用户填的内容整体抓出来。"""
        return {
            "source_kind": self.source_kind_key,
            "sources": self.sources.get("1.0", "end").rstrip("\n"),
            "share_password": self.share_password.get(),
            "work_dir": self.work_picker.value,
            "output_dir": self.output_picker.value,
            "archive_password": self.password_field.get(),
            "site_query": self.site_query.get(),
            "overrides": self.collect_overrides(),
            "suggestions": {
                "cosers": self._suggestions[0],
                "works": self._suggestions[1],
                "characters": self._suggestions[2],
            },
            "coser_profiles": self._coser_profiles,
            "character_profiles": self._character_profiles,
        }

    def restore_state(self, state: dict | None) -> None:
        if not state:
            return

        labels = dict(SOURCE_KIND_OPTIONS)
        saved_kind = str(state.get("source_kind") or "local")
        if saved_kind in labels:
            self.source_kind.set(labels[saved_kind])

        sources = str(state.get("sources") or "")
        if sources:
            self.sources.delete("1.0", "end")
            self.sources.insert("1.0", sources)

        for widget, key in (
            (self.share_password, "share_password"),
            (self.password_field, "archive_password"),
            (self.site_query, "site_query"),
        ):
            value = str(state.get(key) or "")
            if value:
                widget.delete(0, "end")
                widget.insert(0, value)

        if state.get("work_dir"):
            self.work_picker.set(str(state["work_dir"]))
        if state.get("output_dir"):
            self.output_picker.set(str(state["output_dir"]))

        suggestions = dict(state.get("suggestions") or {})
        self._suggestions = (
            list(suggestions.get("cosers") or []),
            list(suggestions.get("works") or []),
            list(suggestions.get("characters") or []),
        )
        self._coser_profiles = dict(state.get("coser_profiles") or {})
        self._character_profiles = {
            str(key): list(value)
            for key, value in dict(state.get("character_profiles") or {}).items()
        }

        self._sync_meta_rows()
        for source, data in dict(state.get("overrides") or {}).items():
            row = self.meta_rows.get(source)
            if row is not None:
                row.restore(dict(data))

        if any(self._suggestions):
            self.lookup_status.configure(
                text=f"Coser {len(self._suggestions[0])} / 作品 {len(self._suggestions[1])} / "
                f"角色 {len(self._suggestions[2])}；选中名称可带入资料"
            )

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

        coser_items = [
            item for item in (result or {}).get("cosers", []) if item.get("name")
        ]
        work_items = [
            item for item in (result or {}).get("works", []) if item.get("name")
        ]
        character_items = [
            item for item in (result or {}).get("characters", []) if item.get("name")
        ]

        # 名称 → 资料；下拉选中时直接回填头像/背景/简介
        self._coser_profiles = {str(item["name"]): item for item in coser_items}
        self._character_profiles = {}
        for item in character_items:
            name = str(item["name"])
            self._character_profiles.setdefault(name, []).append(item)

        cosers = [str(item["name"]) for item in coser_items]
        works = [str(item["name"]) for item in work_items]
        characters = [str(item["name"]) for item in character_items]

        self._suggestions = (cosers, works, characters)
        for row in self.meta_rows.values():
            row.set_suggestions(*self._suggestions)
        self.lookup_status.configure(
            text=f"Coser {len(cosers)} / 作品 {len(works)} / 角色 {len(characters)}；选中名称可带入资料"
        )
        self.controller.log(
            f"站点资料：Coser {len(cosers)}、作品 {len(works)}、角色 {len(characters)}",
            "info",
        )

    def _picked_profile(self, row: MetaRow, key: str, value: str = "") -> None:
        """从站点查询结果的名称下拉里选中后，自动填入已维护的资料。"""
        if not self._row_alive(row):
            return

        name = value.strip() or row.name_of(key)

        if key == "coser":
            data = self._coser_profiles.get(name)
            if not data:
                return
            row.set_profile("coser_avatar", str(data.get("avatar") or ""))
            row.set_profile("coser_background", str(data.get("background") or ""))
            row.set_profile("coser_description", str(data.get("description") or ""))
            row.expand_profile()
            row.set_status("已带入站点 Coser 资料", "success")
            return

        if key == "character":
            items = self._character_profiles.get(name) or []
            if not items:
                return
            work = row.name_of("work").strip().lower()
            data = next(
                (
                    item
                    for item in items
                    if str(item.get("workName") or "").strip().lower() == work
                ),
                items[0],
            )
            row.set_profile("character_description", str(data.get("description") or ""))
            row.set_profile("character_avatar", str(data.get("avatar") or ""))
            row.set_profile("character_background", str(data.get("background") or ""))
            row.expand_profile()
            row.set_status("已带入站点角色资料", "success")

    # ---------------------------------------------------------------- 自动补全

    def _row_alive(self, row: MetaRow) -> bool:
        try:
            return bool(row.winfo_exists())
        except Exception:  # noqa: BLE001 - 控件可能已销毁
            return False

    def _enrich_row(self, row: MetaRow, target: str) -> None:
        if not self._site_configured():
            row.set_status("请先在设置页配置站点", "error")
            self.controller.log("请先在设置页填写站点地址与入库密钥", "warn")
            return

        settings = self.controller.settings
        client = SiteClient(settings.site_base_url, settings.site_token)

        if target == "coser":
            name = row.name_of("coser")
            if not name:
                row.set_status("先填写 Coser 名称或粘贴 X 链接", "error")
                self.controller.log("先填写 Coser 名称（或粘贴 X 链接）再补全", "warn")
                return
            row.set_busy(target, True)
            row.set_status("补全中…")
            self.controller.log(f"正在补全 Coser「{name}」…", "info")
            self.controller.run_async(
                lambda: client.enrich_coser(name),
                lambda result, error: self._apply_coser(row, name, result, error),
            )
            return

        work = row.name_of("work")
        character = row.name_of("character")
        if not work or not character:
            row.set_status("补全角色需要作品名和角色名", "error")
            self.controller.log("补全角色需要先填写作品名和角色名", "warn")
            return
        row.set_busy(target, True)
        row.set_status("补全中…")
        self.controller.log(f"正在补全角色「{work} / {character}」…", "info")
        self.controller.run_async(
            lambda: client.enrich_character(work, character),
            lambda result, error: self._apply_character(row, result, error),
        )

    def _apply_coser(self, row: MetaRow, requested: str, result, error) -> None:
        if not self._row_alive(row):
            return
        row.set_busy("coser", False)
        if error is not None:
            row.set_status("Coser 补全失败", "error")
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
        row.set_status(f"已补全（{source}）", "success")
        self.controller.log(f"Coser 资料已补全：{canonical or requested}（{suffix}）", "success")

    def _apply_character(self, row: MetaRow, result, error) -> None:
        if not self._row_alive(row):
            return
        row.set_busy("character", False)
        if error is not None:
            row.set_status("角色补全失败", "error")
            self.controller.log(f"角色补全失败: {error}", "error")
            return

        data = result or {}
        row.expand_profile()
        row.set_profile("character_description", str(data.get("description") or ""))
        row.set_profile("character_avatar", str(data.get("avatar") or ""))
        row.set_profile("character_background", str(data.get("background") or ""))

        name = str(data.get("name") or "").strip()
        source = str(data.get("source") or "Bangumi/AniList")
        row.set_status(f"已补全（{source}）", "success")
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
        elif self.source_kind_key == "galleryepic":
            # 只做纯解析预检，不联网也不开浏览器
            from ...pipeline.galleryepic import GalleryEpicError, parse_source

            settings = self.controller.settings
            invalid = []
            for source in sources:
                try:
                    parse_source(
                        source,
                        base_url=settings.galleryepic_base_url,
                        default_locale=settings.galleryepic_locale,
                    )
                except GalleryEpicError:
                    invalid.append(source)
            if invalid:
                self.controller.log(
                    f"以下图站输入无法识别：{', '.join(invalid[:3])}", "warn"
                )
            if len(invalid) == len(sources):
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
