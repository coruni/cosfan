"""现代化主题：配色、字体、间距。

配色沿用站点前台的语义色（深色为主 + 一个强调色），
避免工具和站点看起来像两个产品。
"""

from __future__ import annotations

import sys
from dataclasses import dataclass

import customtkinter as ctk


@dataclass(frozen=True)
class Palette:
    """一套配色。"""

    bg: str = "#0f1115"          # 窗口底
    surface: str = "#161a22"     # 卡片
    surface_alt: str = "#1d222c" # 次级卡片 / 输入框
    border: str = "#2a3040"
    hover: str = "#232936"

    text: str = "#e8eaf0"
    text_muted: str = "#9099ab"
    # 提示文字（Hint / 占位符）。太暗在深色底上读不清，
    # 这里取 4.6:1 左右，刚好过 WCAG AA 的小字标准。
    text_dim: str = "#7a8399"

    accent: str = "#4f8cff"      # 主色
    accent_hover: str = "#6ba0ff"
    accent_dim: str = "#2c4a80"

    success: str = "#3ecf8e"
    warn: str = "#f0b429"
    error: str = "#f26d6d"

    titlebar: str = "#13161d"


DARK = Palette()

LIGHT = Palette(
    bg="#f4f6fa",
    surface="#ffffff",
    surface_alt="#eef1f7",
    border="#d9dee8",
    hover="#e7ebf3",
    text="#1b1f27",
    text_muted="#5b6472",
    text_dim="#6f7787",
    accent="#2f6fe4",
    accent_hover="#4a84ea",
    accent_dim="#c3d5f7",
    success="#0a7d4f",
    warn="#8a5f08",
    error="#c93a3a",
    titlebar="#e9edf5",
)


@dataclass(frozen=True)
class Metrics:
    """尺寸与圆角。"""

    radius: int = 10
    radius_sm: int = 6
    titlebar_height: int = 42
    sidebar_width: int = 176
    pad: int = 16
    pad_sm: int = 8
    gap: int = 10


METRICS = Metrics()

#: 字体对象缓存。
#:
#: CTkFont 每次构造都会向 Tk 注册一个字体资源，几百个控件各自 new 一个，
#: 构建页面时大头就耗在这上面（实测设置页 2.2s，缓存后降到 0.9s）。
#: 同一个 (family, size, weight) 完全没理由造第二份。
_FONT_CACHE: dict[tuple[str, str, int, str], ctk.CTkFont] = {}


def clear_font_cache() -> None:
    """窗口重建/销毁后必须清掉：旧字体绑在旧的 Tcl 解释器上。"""
    _FONT_CACHE.clear()


def _font(kind: str, family: str, size: int, weight: str = "normal") -> ctk.CTkFont:
    key = (kind, family, size, weight)
    cached = _FONT_CACHE.get(key)
    if cached is not None:
        return cached

    try:
        font = ctk.CTkFont(family=family, size=size, weight=weight)
    except Exception:  # noqa: BLE001 - 字体缺失时退回默认
        key = (kind, "", size, weight)
        cached = _FONT_CACHE.get(key)
        if cached is not None:
            return cached
        font = ctk.CTkFont(size=size, weight=weight)

    _FONT_CACHE[key] = font
    return font


#: 等宽字体用于日志与路径
def mono_font(size: int = 12) -> ctk.CTkFont:
    family = "Consolas" if sys.platform.startswith("win") else "DejaVu Sans Mono"
    return _font("mono", family, size)


def ui_font(size: int = 13, weight: str = "normal") -> ctk.CTkFont:
    family = "Microsoft YaHei UI" if sys.platform.startswith("win") else "Noto Sans CJK SC"
    return _font("ui", family, size, weight)
