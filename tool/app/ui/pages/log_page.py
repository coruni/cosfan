"""日志页：完整历史 + 等级过滤 + 搜索 + 导出。

流水线页也给了一份日志视图，但那里只有本次运行；
这里保留跨任务的历史（上限由 controller 控制），方便事后排查。
"""

from __future__ import annotations

import tkinter as tk
from datetime import datetime
from pathlib import Path
from typing import TYPE_CHECKING

import customtkinter as ctk

from ...core.logging_setup import LOG_FILE
from ..theme import METRICS, mono_font, ui_font
from ..widgets import Card, Hint

if TYPE_CHECKING:
    from ..app import AppController


#: 过滤等级的下限：值越大保留得越少
LEVEL_WEIGHT = {"debug": 0, "info": 1, "success": 1, "warn": 2, "error": 3}

FILTER_CHOICES = ["全部", "信息以上", "警告以上", "仅错误"]


class LogPage(ctk.CTkFrame):
    def __init__(self, master: tk.Misc, controller: AppController) -> None:
        palette = controller.palette
        super().__init__(master, fg_color=palette.bg)
        self.controller = controller
        self.palette = palette

        self._filter = ctk.StringVar(value=FILTER_CHOICES[0])
        self._keyword = ctk.StringVar(value="")
        self._autoscroll = ctk.BooleanVar(value=True)

        self._build()

    # ---------------------------------------------------------------- 构建

    def _build(self) -> None:
        p = self.palette

        header = ctk.CTkFrame(self, fg_color="transparent")
        header.pack(fill="x", pady=(0, METRICS.gap))

        ctk.CTkLabel(
            header, text="运行日志", font=ui_font(18, "bold"), text_color=p.text, anchor="w"
        ).pack(side="left")

        ctk.CTkButton(
            header,
            text="清空",
            width=64,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text_muted,
            font=ui_font(12),
            command=self._on_clear,
        ).pack(side="right")

        ctk.CTkButton(
            header,
            text="导出到文件",
            width=100,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text,
            font=ui_font(12),
            command=self._on_export,
        ).pack(side="right", padx=(0, 8))

        ctk.CTkButton(
            header,
            text="复制全部",
            width=88,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text,
            font=ui_font(12),
            command=self._on_copy,
        ).pack(side="right", padx=(0, 8))

        # --- 工具栏
        bar = ctk.CTkFrame(self, fg_color="transparent")
        bar.pack(fill="x", pady=(0, METRICS.gap))

        ctk.CTkLabel(
            bar, text="级别", font=ui_font(12), text_color=p.text_muted, anchor="w"
        ).pack(side="left")

        ctk.CTkOptionMenu(
            bar,
            values=FILTER_CHOICES,
            variable=self._filter,
            width=110,
            height=30,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            button_color=p.surface_alt,
            button_hover_color=p.hover,
            dropdown_fg_color=p.surface,
            dropdown_hover_color=p.hover,
            text_color=p.text,
            font=ui_font(11),
            command=lambda _v: self.render(),
        ).pack(side="left", padx=(8, 16))

        search = ctk.CTkEntry(
            bar,
            height=30,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            placeholder_text="搜索关键词…",
            placeholder_text_color=p.text_dim,
            font=ui_font(11),
            textvariable=self._keyword,
        )
        search.pack(side="left", fill="x", expand=True)
        search.bind("<KeyRelease>", lambda _e: self.render())

        ctk.CTkCheckBox(
            bar,
            text="自动滚动",
            variable=self._autoscroll,
            width=90,
            height=24,
            checkbox_width=16,
            checkbox_height=16,
            corner_radius=4,
            fg_color=p.accent,
            hover_color=p.accent_hover,
            border_color=p.border,
            text_color=p.text_muted,
            font=ui_font(11),
        ).pack(side="left", padx=(12, 0))

        self.count_label = ctk.CTkLabel(
            bar, text="共 0 条", font=ui_font(11), text_color=p.text_dim, anchor="e"
        )
        self.count_label.pack(side="left", padx=(12, 0))

        # --- 正文
        card = Card(self, palette=p)
        card.pack(fill="both", expand=True)

        ctk.CTkLabel(
            card.content,
            text="纯文本视图（Ctrl+A 可全选）",
            font=ui_font(10),
            text_color=p.text_dim,
            anchor="w",
        ).pack(fill="x", pady=(0, 4))

        self.textbox = ctk.CTkTextbox(
            card.content,
            fg_color=p.surface_alt,
            text_color=p.text_muted,
            font=mono_font(11),
            corner_radius=METRICS.radius_sm,
            border_width=0,
            wrap="none",
        )
        self.textbox.pack(fill="both", expand=True)

        inner: tk.Text = self.textbox._textbox  # type: ignore[attr-defined]
        inner.tag_config("debug", foreground=p.text_dim)
        inner.tag_config("info", foreground=p.text_muted)
        inner.tag_config("success", foreground=p.success)
        inner.tag_config("warn", foreground=p.warn)
        inner.tag_config("error", foreground=p.error)
        self._tagged = inner

        Hint(
            self,
            text=f"同一份日志也会写入 {LOG_FILE}（按 5 MB 轮转，保留 3 个历史文件）",
            palette=p,
            wrap=900,
        ).pack(fill="x", pady=(6, 0))

    # ---------------------------------------------------------------- 渲染

    def _minimum_level(self) -> int:
        return {0: 0, 1: 1, 2: 2, 3: 3}.get(FILTER_CHOICES.index(self._filter.get()), 0)

    def _passes(self, record) -> bool:
        if LEVEL_WEIGHT.get(record.level, 1) < self._minimum_level():
            return False
        keyword = self._keyword.get().strip().lower()
        return not keyword or keyword in record.message.lower()

    def render(self, limit: int | None = None) -> None:
        """按当前过滤条件重画。

        limit：只画最近 N 条。历史可能上千条，一次性灌进 Text 控件
        会明显卡顿；切回本页时只需要看到最近那段就够了。
        """
        self._tagged.configure(state="normal")
        self._tagged.delete("1.0", "end")

        records = self._visible_records(limit)
        for record in records:
            self._tagged.insert("end", record.message + "\n", record.level)

        self._tagged.configure(state="disabled")
        if self._autoscroll.get():
            self._tagged.see("end")

        self._update_count(drawn=len(records))

    def _visible_records(self, limit: int | None = None):
        records = [r for r in self.controller.history if self._passes(r)]
        if limit is not None and len(records) > limit:
            return records[-limit:]
        return records

    def append(self, record) -> None:
        """增量追加一条，不必整页重画。"""
        self.append_many([record])

    def append_many(self, records: list) -> None:
        """批量追加：一次写多行，避免逐条刷屏。"""
        if not records:
            return

        items = [r for r in records if self._passes(r)]
        if not items:
            self._update_count()
            return

        self._tagged.configure(state="normal")
        for record in items:
            self._tagged.insert("end", record.message + "\n", record.level)
        self._tagged.configure(state="disabled")
        if self._autoscroll.get():
            self._tagged.see("end")
        self._update_count()

    def _update_count(self, shown: int | None = None, drawn: int | None = None) -> None:
        total = len(self.controller.history)
        if shown is None:
            shown = sum(1 for r in self.controller.history if self._passes(r))
        text = f"共 {total} 条 · 显示 {shown} 条"
        if drawn is not None and drawn < shown:
            text += f"（最近 {drawn} 条）"
        self.count_label.configure(text=text)

    # ---------------------------------------------------------------- 操作

    def _on_clear(self) -> None:
        self.controller.clear_history()
        self.controller.log("日志已清空", "info")

    def _on_copy(self) -> None:
        text = self._tagged.get("1.0", "end-1c")
        self.clipboard_clear()
        self.clipboard_append(text)
        self.controller.log("已复制到剪贴板", "success")

    def _on_export(self) -> None:
        from tkinter import filedialog

        default = f"cosfan-log-{datetime.now():%Y%m%d-%H%M%S}.txt"
        path = filedialog.asksaveasfilename(
            title="导出日志",
            defaultextension=".txt",
            initialfile=default,
            filetypes=[("文本文件", "*.txt"), ("全部文件", "*.*")],
        )
        if not path:
            return
        try:
            target = Path(path)
            target.write_text(self._tagged.get("1.0", "end-1c"), encoding="utf-8")
            self.controller.log(f"日志已导出: {target}", "success")
        except OSError as exc:
            self.controller.log(f"导出失败: {exc}", "error")
