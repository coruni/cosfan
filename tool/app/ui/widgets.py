"""可复用 UI 组件。

统一在这里定义，页面只组合，不重复写样式——
这样改配色或圆角只需要动一个地方。
"""

from __future__ import annotations

import tkinter as tk
import traceback
from collections.abc import Callable
from pathlib import Path

import customtkinter as ctk

from .theme import METRICS, Palette, mono_font, ui_font


class Card(ctk.CTkFrame):
    """带描边的卡片容器。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        palette: Palette,
        title: str = "",
        subtitle: str = "",
        **kwargs: object,
    ) -> None:
        super().__init__(
            master,
            corner_radius=METRICS.radius,
            fg_color=palette.surface,
            border_width=1,
            border_color=palette.border,
            **kwargs,
        )
        self.palette = palette
        self._inner_pad = METRICS.pad

        if title:
            header = ctk.CTkFrame(self, fg_color="transparent")
            header.pack(fill="x", padx=self._inner_pad, pady=(self._inner_pad, 0))

            ctk.CTkLabel(
                header,
                text=title,
                font=ui_font(14, "bold"),
                text_color=palette.text,
                anchor="w",
            ).pack(side="left")

            if subtitle:
                ctk.CTkLabel(
                    header,
                    text=subtitle,
                    font=ui_font(11),
                    text_color=palette.text_dim,
                    anchor="e",
                ).pack(side="right")

        self.content = ctk.CTkFrame(self, fg_color="transparent")
        self.content.pack(fill="both", expand=True, padx=self._inner_pad, pady=self._inner_pad)


class SectionTitle(ctk.CTkLabel):
    def __init__(self, master: tk.Misc, *, text: str, palette: Palette, size: int = 18) -> None:
        super().__init__(
            master,
            text=text,
            font=ui_font(size, "bold"),
            text_color=palette.text,
            anchor="w",
        )


class Hint(ctk.CTkLabel):
    """小号说明文字。"""

    def __init__(self, master: tk.Misc, *, text: str, palette: Palette, wrap: int = 0) -> None:
        super().__init__(
            master,
            text=text,
            font=ui_font(11),
            text_color=palette.text_dim,
            anchor="w",
            justify="left",
            wraplength=wrap,
        )


class Field(ctk.CTkFrame):
    """标签 + 输入框 + 说明。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        palette: Palette,
        label: str,
        value: str = "",
        placeholder: str = "",
        hint: str = "",
        show: str | None = None,
    ) -> None:
        super().__init__(master, fg_color="transparent")
        self.palette = palette

        ctk.CTkLabel(
            self,
            text=label,
            font=ui_font(12),
            text_color=palette.text_muted,
            anchor="w",
        ).pack(fill="x")

        self.entry = ctk.CTkEntry(
            self,
            height=34,
            corner_radius=METRICS.radius_sm,
            fg_color=palette.surface_alt,
            border_color=palette.border,
            text_color=palette.text,
            placeholder_text=placeholder,
            placeholder_text_color=palette.text_dim,
            font=ui_font(12),
            show=show,
        )
        self.entry.pack(fill="x", pady=(4, 0))
        if value:
            self.entry.insert(0, value)

        if hint:
            Hint(self, text=hint, palette=palette).pack(fill="x", pady=(3, 0))

    @property
    def value(self) -> str:
        return self.entry.get().strip()

    def set(self, text: str) -> None:
        self.entry.delete(0, "end")
        self.entry.insert(0, text)


class TextAreaField(ctk.CTkFrame):
    """多行文本输入：标签 + 文本框 + 说明。用于密码本、广告规则这类列表。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        palette: Palette,
        label: str,
        value: str = "",
        hint: str = "",
        height: int = 96,
    ) -> None:
        super().__init__(master, fg_color="transparent")
        self.palette = palette

        ctk.CTkLabel(
            self,
            text=label,
            font=ui_font(12),
            text_color=palette.text_muted,
            anchor="w",
        ).pack(fill="x")

        # 注意：CTkTextbox 不支持 placeholder_text（和 CTkEntry 不同），
        # 占位说明只能靠下面的 hint 标签表达。
        self.textbox = ctk.CTkTextbox(
            self,
            height=height,
            corner_radius=METRICS.radius_sm,
            fg_color=palette.surface_alt,
            border_width=1,
            border_color=palette.border,
            text_color=palette.text,
            font=mono_font(11),
            wrap="none",
        )
        self.textbox.pack(fill="x", pady=(4, 0))
        if value:
            self.textbox.insert("1.0", value)

        if hint:
            Hint(self, text=hint, palette=palette).pack(fill="x", pady=(3, 0))

    @property
    def lines(self) -> list[str]:
        """非空行，已去首尾空白。"""
        raw = self.textbox.get("1.0", "end")
        return [line.strip() for line in raw.splitlines() if line.strip()]

    @property
    def value(self) -> str:
        return self.textbox.get("1.0", "end").strip()

    def set(self, text: str) -> None:
        self.textbox.delete("1.0", "end")
        self.textbox.insert("1.0", text)


class PathPicker(ctk.CTkFrame):
    """路径输入 + 浏览按钮。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        palette: Palette,
        label: str,
        value: str = "",
        mode: str = "directory",
        hint: str = "",
    ) -> None:
        super().__init__(master, fg_color="transparent")
        self.palette = palette
        self.mode = mode

        ctk.CTkLabel(
            self,
            text=label,
            font=ui_font(12),
            text_color=palette.text_muted,
            anchor="w",
        ).pack(fill="x")

        row = ctk.CTkFrame(self, fg_color="transparent")
        row.pack(fill="x", pady=(4, 0))

        self.entry = ctk.CTkEntry(
            row,
            height=34,
            corner_radius=METRICS.radius_sm,
            fg_color=palette.surface_alt,
            border_color=palette.border,
            text_color=palette.text,
            font=ui_font(12),
        )
        self.entry.pack(side="left", fill="x", expand=True)
        if value:
            self.entry.insert(0, value)

        ctk.CTkButton(
            row,
            text="浏览",
            width=64,
            height=34,
            corner_radius=METRICS.radius_sm,
            fg_color=palette.surface_alt,
            hover_color=palette.hover,
            text_color=palette.text,
            font=ui_font(12),
            command=self._browse,
        ).pack(side="left", padx=(6, 0))

        if hint:
            Hint(self, text=hint, palette=palette).pack(fill="x", pady=(3, 0))

    def _browse(self) -> None:
        from tkinter import filedialog

        if self.mode == "directory":
            chosen = filedialog.askdirectory(initialdir=self.value or str(Path.home()))
        else:
            chosen = filedialog.askopenfilename(initialdir=str(Path.home()))
        if chosen:
            self.entry.delete(0, "end")
            self.entry.insert(0, chosen)

    @property
    def value(self) -> str:
        return self.entry.get().strip()

    def set(self, text: str) -> None:
        self.entry.delete(0, "end")
        self.entry.insert(0, text)


class StatusDot(ctk.CTkLabel):
    """阶段状态圆点。"""

    COLORS = {
        "idle": ("○", "text_dim"),
        "running": ("◐", "accent"),
        "ok": ("●", "success"),
        "fail": ("●", "error"),
        "skip": ("◇", "text_dim"),
    }

    def __init__(self, master: tk.Misc, *, palette: Palette) -> None:
        super().__init__(master, text="○", font=ui_font(14), text_color=palette.text_dim, width=20)
        self.palette = palette

    def set_status(self, status: str) -> None:
        symbol, color_name = self.COLORS.get(status, ("○", "text_dim"))
        self.configure(text=symbol, text_color=getattr(self.palette, color_name))


class StageRow(ctk.CTkFrame):
    """流水线中的一个阶段：圆点 + 名称 + 状态文字。"""

    def __init__(self, master: tk.Misc, *, palette: Palette, index: int, label: str) -> None:
        super().__init__(master, fg_color="transparent", height=26)
        self.palette = palette
        self.pack_propagate(False)

        self.dot = StatusDot(self, palette=palette)
        self.dot.pack(side="left")

        ctk.CTkLabel(
            self,
            text=f"{index}. {label}",
            font=ui_font(12),
            text_color=palette.text,
            anchor="w",
            width=100,
        ).pack(side="left")

        self.detail = ctk.CTkLabel(
            self,
            text="",
            font=ui_font(11),
            text_color=palette.text_dim,
            anchor="w",
        )
        self.detail.pack(side="left", fill="x", expand=True)

    def update_state(self, status: str, detail: str = "") -> None:
        self.dot.set_status(status)
        self.detail.configure(
            text=detail,
            text_color=self.palette.text_muted if status == "running" else self.palette.text_dim,
        )


class Badge(ctk.CTkLabel):
    """小标签。"""

    def __init__(self, master: tk.Misc, *, text: str, palette: Palette, tone: str = "muted") -> None:
        color = {
            "accent": palette.accent,
            "success": palette.success,
            "warn": palette.warn,
            "error": palette.error,
            "muted": palette.text_dim,
        }.get(tone, palette.text_dim)

        super().__init__(
            master,
            text=text,
            font=ui_font(10, "bold"),
            text_color=color,
            fg_color="transparent",
            corner_radius=METRICS.radius_sm,
        )


class LogView(ctk.CTkFrame):
    """只读日志视图，带自动滚动与等级着色。"""

    LEVEL_TAGS = {
        "info": "info",
        "warn": "warn",
        "error": "error",
        "success": "success",
        "debug": "debug",
    }

    def __init__(self, master: tk.Misc, *, palette: Palette) -> None:
        super().__init__(master, fg_color=palette.surface_alt, corner_radius=METRICS.radius_sm)

        self.textbox = ctk.CTkTextbox(
            self,
            fg_color=palette.surface_alt,
            text_color=palette.text_muted,
            font=mono_font(11),
            corner_radius=METRICS.radius_sm,
            border_width=0,
            wrap="none",
        )
        self.textbox.pack(fill="both", expand=True, padx=2, pady=2)
        self.textbox.configure(state="disabled")

        # 用底层 tk 文本配置颜色标签
        inner: tk.Text = self.textbox._textbox  # type: ignore[attr-defined]
        inner.tag_config("info", foreground=palette.text_muted)
        inner.tag_config("warn", foreground=palette.warn)
        inner.tag_config("error", foreground=palette.error)
        inner.tag_config("success", foreground=palette.success)
        inner.tag_config("debug", foreground=palette.text_dim)

        self._max_lines = 2000

    def append(self, message: str, level: str = "info") -> None:
        self.append_many([(message, level)])

    def append_many(self, items: list[tuple[str, str]]) -> None:
        """批量追加。

        逐条 insert 看着简单，但流水线一秒能吐几十条日志，
        每条都要开关 state、算行数、滚动到底 —— 这是界面卡顿的主因。
        合并成一次写入后成本与条数几乎无关。
        """
        if not items:
            return

        inner: tk.Text = self.textbox._textbox  # type: ignore[attr-defined]
        self.textbox.configure(state="normal")
        for message, level in items:
            inner.insert("end", f"{message}\n", self.LEVEL_TAGS.get(level, "info"))

        # 控制内存：超过上限就删掉最早的行
        line_count = int(inner.index("end-1c").split(".")[0])
        if line_count > self._max_lines:
            inner.delete("1.0", f"{line_count - self._max_lines}.0")

        self.textbox.see("end")
        self.textbox.configure(state="disabled")

    def clear(self) -> None:
        self.textbox.configure(state="normal")
        self.textbox.delete("1.0", "end")
        self.textbox.configure(state="disabled")

    def dump(self) -> str:
        return self.textbox.get("1.0", "end")


class ToggleRow(ctk.CTkFrame):
    """一行开关：标题 + 说明 + switch。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        palette: Palette,
        title: str,
        hint: str = "",
        value: bool = False,
        command: Callable[[bool], None] | None = None,
    ) -> None:
        super().__init__(master, fg_color="transparent")
        self.palette = palette

        left = ctk.CTkFrame(self, fg_color="transparent")
        left.pack(side="left", fill="x", expand=True)

        ctk.CTkLabel(
            left, text=title, font=ui_font(12), text_color=palette.text, anchor="w"
        ).pack(fill="x")
        if hint:
            Hint(left, text=hint, palette=palette).pack(fill="x")

        self.var = tk.BooleanVar(value=value)
        self.switch = ctk.CTkSwitch(
            self,
            text="",
            width=44,
            variable=self.var,
            onvalue=True,
            offvalue=False,
            progress_color=palette.accent,
            fg_color=palette.border,
            button_color=palette.text_muted,
            button_hover_color=palette.text,
            command=lambda: command(bool(self.var.get())) if command else None,
        )
        self.switch.pack(side="right")

    @property
    def value(self) -> bool:
        return bool(self.var.get())

    def set(self, value: bool) -> None:
        self.var.set(value)


class DeferredBuild:
    """把一串构建任务分散到多个事件循环里执行。

    CustomTkinter 每个控件都要建画布、算 DPI 缩放，一百多个控件一次性
    建完要两秒多，这期间窗口完全不响应——用户看到的就是「卡死」。
    改成每帧建一块，点击立刻有画面，剩下的逐块补上。
    """

    def __init__(
        self, widget: tk.Misc, tasks: list[Callable[[], None]], *, delay: int = 1
    ) -> None:
        self._widget = widget
        self._tasks = list(tasks)
        self._delay = max(0, delay)

    # ---------------------------------------------------------------- 外部

    @property
    def pending(self) -> bool:
        return bool(self._tasks)

    def start(self) -> None:
        self._step()

    def flush(self) -> None:
        """同步跑完剩下的任务。

        保存设置/读取表单前必须调用：否则用户手快，控件还没建出来就点保存，
        会读不到值（或者读不到控件直接抛 AttributeError）。
        """
        while self._tasks:
            task = self._tasks.pop(0)
            try:
                task()
            except Exception:  # noqa: BLE001 - 单块失败不该阻断其他块
                traceback.print_exc()

    # ---------------------------------------------------------------- 内部

    def _step(self) -> None:
        if not self._tasks:
            return

        task = self._tasks.pop(0)
        try:
            task()
        except Exception:  # noqa: BLE001
            traceback.print_exc()

        if not self._tasks:
            return
        try:
            self._widget.after(self._delay, self._step)
        except tk.TclError:
            pass  # 窗口已销毁


__all__ = [
    "Badge",
    "Card",
    "DeferredBuild",
    "Field",
    "Hint",
    "LogView",
    "PathPicker",
    "SectionTitle",
    "StageRow",
    "StatusDot",
    "TextAreaField",
    "ToggleRow",
]
