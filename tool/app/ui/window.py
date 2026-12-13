"""无边框窗口外壳。

原生标题栏全部去掉（overrideredirect），自己画一条：
    - 拖拽移动（按住标题栏）
    - 双击最大化 / 还原
    - 最小化 / 最大化 / 关闭
    - 四边八角拖拽缩放

两个平台坑：
1. Windows 上 `overrideredirect(True)` 后 `iconify()` 无效。
   做法是先关掉 overrideredirect 再最小化，恢复时（<Map>）重新打开。
2. Linux 某些窗口管理器不给无边框窗口焦点，需要显式 `focus_force()`。
"""

from __future__ import annotations

import sys
import tkinter as tk
from collections.abc import Callable

import customtkinter as ctk

from .theme import DARK, METRICS, Palette, ui_font

IS_WINDOWS = sys.platform.startswith("win")

#: 缩放手柄的厚度（像素）
GRIP = 4


def enable_dpi_awareness() -> None:
    """Windows 高分屏下避免界面模糊。必须在创建窗口前调用。"""
    if not IS_WINDOWS:
        return
    try:
        from ctypes import windll

        windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_AWARE_V2
    except Exception:  # noqa: BLE001 - 老系统没有 shcore，忽略
        try:
            from ctypes import windll

            windll.user32.SetProcessDPIAware()
        except Exception:  # noqa: BLE001
            pass


class TitleBar(ctk.CTkFrame):
    """自绘标题栏：左侧标题，右侧三个按钮。"""

    def __init__(
        self,
        master: tk.Misc,
        *,
        title: str,
        palette: Palette,
        on_minimize: Callable[[], None],
        on_maximize: Callable[[], None],
        on_close: Callable[[], None],
    ) -> None:
        super().__init__(
            master,
            height=METRICS.titlebar_height,
            corner_radius=0,
            fg_color=palette.titlebar,
        )
        self.palette = palette
        self.pack_propagate(False)

        # 左：应用名 + 版本
        brand = ctk.CTkLabel(
            self,
            text=f"◈  {title}",
            font=ui_font(13, "bold"),
            text_color=palette.text,
            anchor="w",
        )
        brand.pack(side="left", padx=(14, 0), pady=8)

        # 右：窗口按钮（从右往左排）
        self._button(self, "✕", on_close, hover=palette.error, name="close")
        self._button(self, "❐", on_maximize, name="max")
        self._button(self, "—", on_minimize, name="min")

    def _button(
        self,
        master: tk.Misc,
        text: str,
        command: Callable[[], None],
        *,
        hover: str | None = None,
        name: str = "",
    ) -> ctk.CTkButton:
        button = ctk.CTkButton(
            master,
            text=text,
            width=44,
            height=30,
            corner_radius=0,
            fg_color="transparent",
            hover_color=hover or self.palette.hover,
            text_color=self.palette.text_muted,
            font=ui_font(13),
            command=command,
        )
        button.pack(side="right", padx=(0, 0))
        if name:
            setattr(self, f"btn_{name}", button)
        return button


class BorderlessWindow(ctk.CTk):
    """无边框主窗口基类。

    子类只需实现 `build_body(parent)`，把内容塞进 `self.body`。
    """

    def __init__(
        self,
        *,
        title: str = "文章处理工具",
        size: tuple[int, int] = (1180, 760),
        min_size: tuple[int, int] = (900, 600),
        palette: Palette | None = None,
    ) -> None:
        enable_dpi_awareness()
        super().__init__(fg_color=(palette or DARK).bg)

        self.palette = palette or DARK
        self._title = title
        self._min_size = min_size
        self._maximized = False
        self._restore_geometry = ""

        self.title(title)
        self.geometry(f"{size[0]}x{size[1]}")
        self.minsize(*min_size)

        # 无边框窗口交给系统放置会落到奇怪的角落（甚至 0,0 或屏幕外），
        # 这里自己算一个居中的位置：水平居中，垂直略偏上，视觉更稳。
        screen_w = self.winfo_screenwidth()
        screen_h = self.winfo_screenheight()
        pos_x = max(0, (screen_w - size[0]) // 2)
        pos_y = max(0, (screen_h - size[1]) // 3)
        self.geometry(f"{size[0]}x{size[1]}+{pos_x}+{pos_y}")

        # 去掉系统标题栏 / 边框
        self.overrideredirect(True)
        self.configure(fg_color=self.palette.bg)

        self._build_shell()
        self._bind_window_events()
        self._bind_drag()

        # Linux 下无边框窗口可能拿不到焦点
        if not IS_WINDOWS:
            self.after(50, self.focus_force)

    # ---------------------------------------------------------------- 结构

    def _destroy_shell(self) -> None:
        """拆掉上一套外壳。

        换主题只能整棵控件树重建（CustomTkinter 的颜色在构造时写死），
        而 `_build_shell()` 是会被二次调用的。如果只建不拆，旧外壳仍然
        `pack` 在窗口上，新旧两套各占一半高度——界面上就是两层标题栏、
        两个 body 叠在一起，看着完全错乱。缩放手柄同理，每换一次主题
        就在边框上多叠 8 个。
        """
        for frame in getattr(self, "_grips", {}).values():
            try:
                frame.destroy()
            except tk.TclError:
                pass
        self._grips = {}

        outer = getattr(self, "_outer", None)
        if outer is not None:
            try:
                outer.destroy()
            except tk.TclError:
                pass
        self._outer = None

    def _build_shell(self) -> None:
        # 幂等：初始化时是空操作，换主题时先把旧的一套清掉
        self._destroy_shell()

        outer = ctk.CTkFrame(self, corner_radius=0, fg_color=self.palette.bg)
        outer.pack(fill="both", expand=True)
        self._outer = outer

        # 一圈细边框，让无边框窗口在浅色背景上也有轮廓
        self._border = tk.Frame(outer, bg=self.palette.border)
        self._border.pack(fill="both", expand=True, padx=1, pady=1)

        container = ctk.CTkFrame(self._border, corner_radius=0, fg_color=self.palette.bg)
        container.pack(fill="both", expand=True)

        self.titlebar = TitleBar(
            container,
            title=self._title,
            palette=self.palette,
            on_minimize=self.minimize,
            on_maximize=self.toggle_maximize,
            on_close=self.close,
        )
        self.titlebar.pack(fill="x", side="top")

        # 标题栏下方一条分割线
        tk.Frame(container, bg=self.palette.border, height=1).pack(fill="x")

        self.body = ctk.CTkFrame(container, corner_radius=0, fg_color=self.palette.bg)
        self.body.pack(fill="both", expand=True)

        self._create_grips()

    def _create_grips(self) -> None:
        """八个方向的缩放手柄。放在最上层，所以子控件不会挡住它们。"""
        cursors = {
            "n": "size_ns", "s": "size_ns", "w": "size_we", "e": "size_we",
            "nw": "size_nw_se", "se": "size_nw_se", "ne": "size_ne_sw", "sw": "size_ne_sw",
        }
        self._grips: dict[str, tk.Frame] = {}
        for name, cursor in cursors.items():
            frame = tk.Frame(self, bg=self.palette.border, cursor=cursor)
            frame.bind("<ButtonPress-1>", lambda e, n=name: self._resize_start(e, n))
            frame.bind("<B1-Motion>", self._resize_move)
            frame.bind("<ButtonRelease-1>", self._resize_end)
            self._grips[name] = frame
        self._layout_grips()

    def _layout_grips(self) -> None:
        g = GRIP
        w = self.winfo_width()
        h = self.winfo_height()
        places = {
            "n": (0, 0, w, g), "s": (0, h - g, w, g),
            "w": (0, 0, g, h), "e": (w - g, 0, g, h),
            "nw": (0, 0, g, g), "se": (w - g, h - g, g, g),
            "ne": (w - g, 0, g, g), "sw": (0, h - g, g, g),
        }
        for name, (x, y, width, height) in places.items():
            self._grips[name].place(x=x, y=y, width=width, height=height)
            self._grips[name].lift()

    # ---------------------------------------------------------------- 事件

    def _bind_window_events(self) -> None:
        self.bind("<Configure>", self._on_configure)
        self.bind("<Map>", self._on_map)

    def _on_configure(self, event: tk.Event) -> None:
        if event.widget is self and not self._maximized:
            self._layout_grips()

    def _bind_drag(self) -> None:
        """标题栏拖拽。绑在标题栏及其子控件上，否则点在文字上拖不动。"""
        targets: list[tk.Misc] = [self.titlebar]
        targets.extend(self.titlebar.winfo_children())

        for widget in targets:
            # 按钮自己有点击行为，不要抢它的拖拽
            if isinstance(widget, ctk.CTkButton):
                continue
            widget.bind("<ButtonPress-1>", self._drag_start)
            widget.bind("<B1-Motion>", self._drag_move)
            widget.bind("<Double-Button-1>", lambda _e: self.toggle_maximize())

    def _drag_start(self, event: tk.Event) -> None:
        self._drag_offset = (event.x_root - self.winfo_x(), event.y_root - self.winfo_y())

    def _drag_move(self, event: tk.Event) -> None:
        if self._maximized:
            return
        offset_x, offset_y = getattr(self, "_drag_offset", (0, 0))
        self.geometry(f"+{event.x_root - offset_x}+{event.y_root - offset_y}")

    # ---------------------------------------------------------------- 缩放

    def _resize_start(self, event: tk.Event, direction: str) -> None:
        self._resize_dir = direction
        self._resize_origin = (
            event.x_root,
            event.y_root,
            self.winfo_x(),
            self.winfo_y(),
            self.winfo_width(),
            self.winfo_height(),
        )

    def _resize_move(self, event: tk.Event) -> None:
        if not hasattr(self, "_resize_dir"):
            return
        direction = self._resize_dir
        start_x, start_y, win_x, win_y, win_w, win_h = self._resize_origin
        delta_x = event.x_root - start_x
        delta_y = event.y_root - start_y

        min_w, min_h = self._min_size
        new_x, new_y, new_w, new_h = win_x, win_y, win_w, win_h

        if "e" in direction:
            new_w = max(min_w, win_w + delta_x)
        if "s" in direction:
            new_h = max(min_h, win_h + delta_y)
        if "w" in direction:
            new_w = max(min_w, win_w - delta_x)
            new_x = win_x + (win_w - new_w)
        if "n" in direction:
            new_h = max(min_h, win_h - delta_y)
            new_y = win_y + (win_h - new_h)

        self.geometry(f"{new_w}x{new_h}+{new_x}+{new_y}")

    def _resize_end(self, _event: tk.Event) -> None:
        self._resize_dir = ""

    # ---------------------------------------------------------------- 窗口操作

    def minimize(self) -> None:
        """Windows 上必须先取消 overrideredirect，否则 iconify 无效。"""
        if IS_WINDOWS:
            self.overrideredirect(False)
            self.iconify()
        else:
            self.iconify()

    def _on_map(self, _event: tk.Event) -> None:
        # 从最小化恢复后，把无边框重新打开
        if IS_WINDOWS and not self.overrideredirect():
            self.overrideredirect(True)
            self.after(10, self._layout_grips)

    def toggle_maximize(self) -> None:
        if self._maximized:
            self._maximized = False
            if self._restore_geometry:
                self.geometry(self._restore_geometry)
            self.titlebar.btn_max.configure(text="❐")
        else:
            self._restore_geometry = self.geometry()
            screen_w = self.winfo_screenwidth()
            screen_h = self.winfo_screenheight()
            self.geometry(f"{screen_w}x{screen_h}+0+0")
            self._maximized = True
            self.titlebar.btn_max.configure(text="❐")

        self.after(20, self._layout_grips)

    def close(self) -> None:
        self.destroy()

    def set_title(self, text: str) -> None:
        self._title = text
        self.title(text)


__all__ = ["BorderlessWindow", "TitleBar", "enable_dpi_awareness"]
