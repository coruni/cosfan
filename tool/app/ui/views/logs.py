"""日志页：完整历史 + 等级开关 + 关键词过滤 + 导出。"""

from __future__ import annotations

from typing import Any

import pyzed as pz
from pyzed import ui

from ...core.logging_setup import LOG_FILE
from . import common


def build(app: Any) -> Any:
    counts = app.log_counts()
    start = [ui.heading("日志", level=3)]
    for level, label, tint in (
        ("warning", "警告", "warning"),
        ("error", "错误", "error"),
    ):
        if counts.get(level):
            start.append(ui.badge(f"{label} {counts[level]}", tint=tint, size="sm"))

    header = pz.flex(
        [
            pz.flex(start, align="center", gap=8),
            pz.space(width="fill"),
            ui.label(f"共 {sum(counts.values())} 条", size="sm", color="text_muted"),
            ui.button("导出", icon="download", variant="ghost", size="sm", on_press=app.export_logs),
        ],
        align="center",
    )

    console = ui.console(
        app.log_entries,
        query=app.log_query,
        on_query=app.set_log_query,
        hidden=app.hidden_levels,
        on_toggle_level=app.toggle_level,
        on_clear=app.clear_logs,
        on_copy=app.copy_logs,
        sources=app.log_sources(),
        source=app.log_source,
        on_source=app.set_log_source,
        show_source=bool(app.log_sources()),
        placeholder="过滤日志…",
        empty="还没有日志。跑一次任务，这里会有全过程记录。",
        font_size=12.5,
    )

    return pz.column(
        [
            header,
            pz.container(
                console,
                height="fill",
                width="fill",
                bg=app.resolved_theme().surface,
                border_color=app.resolved_theme().border,
                border_width=1.0,
                radius=app.resolved_theme().radius,
                clip=True,
            ),
            common.hint(f"同一份日志也会写入 {LOG_FILE}（按 5 MB 轮转，保留 3 个历史文件）"),
        ],
        spacing=10,
        padding=12,
        height="fill",
    )


__all__ = ["build"]
