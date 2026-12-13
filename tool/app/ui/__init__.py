"""CustomTkinter 无边框界面。

    theme    配色、字体、尺寸
    widgets  可复用组件（卡片 / 输入 / 阶段行 / 日志视图）
    window   无边框窗口外壳（自绘标题栏、拖拽缩放）
    pages    各功能页
    app      AppController：导航、事件桥、任务调度
"""

from .theme import DARK, LIGHT, METRICS, Palette
from .window import BorderlessWindow, enable_dpi_awareness

__all__ = [
    "DARK",
    "LIGHT",
    "METRICS",
    "BorderlessWindow",
    "Palette",
    "enable_dpi_awareness",
]
