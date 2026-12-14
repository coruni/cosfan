"""Pyzed 界面：Rust/Iced 渲染的采集工具。

    app        CollectionApp：状态、任务调度、事件桥
    views      四个页面（采集 / 存储 / 设置 / 日志）
    model      采集表格的行模型与状态色
    bridge     后台线程事件 → UI 线程的攒批通道

Pyzed 是声明式的：状态全部放在 App 上，`view()` 把状态画出来。
没有控件引用，也就没有「延迟回调打到已销毁控件」这类问题。
"""

from .app import CollectionApp, main

__all__ = ["CollectionApp", "main"]
