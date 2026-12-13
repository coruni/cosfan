"""流水线页：输入源 → 跑一条龙 → 看进度与日志。"""

from __future__ import annotations

import tkinter as tk
from pathlib import Path
from typing import TYPE_CHECKING

import customtkinter as ctk

from ...core.config import ARCHIVE_EXTENSIONS
from ...core.process import human_size
from ...pipeline.runner import STAGES
from ..theme import METRICS, mono_font, ui_font
from ..widgets import Card, Hint, LogView, PathPicker, StageRow

if TYPE_CHECKING:
    from ..app import AppController


class PipelinePage(ctk.CTkFrame):
    """主页面。"""

    def __init__(self, master: tk.Misc, controller: AppController) -> None:
        palette = controller.palette
        super().__init__(master, fg_color=palette.bg)
        self.controller = controller
        self.palette = palette
        self.stage_rows: dict[str, StageRow] = {}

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

        self._reset_stages()
        self.progress.set(0)
        self.percent_label.configure(text="0%")

        started = self.controller.start_job(
            sources=sources,
            source_kind=self.source_kind_key,
            share_password=self.share_password.get().strip(),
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
