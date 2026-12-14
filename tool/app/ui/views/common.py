"""页面共用的小组件：状态徽章、说明文字、设置分组、数字输入。"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Sequence
from typing import Any

import pyzed as pz
from pyzed import ui

from ..model import KIND_LABEL, STATUS_ICON, STATUS_TINT


def status_badge(status: str, *, size: str = "sm") -> Any:
    """行状态徽章：等待/处理中/完成/失败各有配色。"""
    return ui.badge(
        status or "等待",
        tint=STATUS_TINT.get(status, "hint"),
        icon=STATUS_ICON.get(status),
        size=size,
    )


def kind_badge(kind: str) -> Any:
    label = KIND_LABEL.get(kind, kind or "本地")
    return ui.badge(label, tint="hint", size="sm")


def hint(text: str, *, size: str = "sm") -> Any:
    """灰色说明文字，统一行高，避免表单忽高忽低。"""
    return ui.label(text, size=size, color="text_muted", wrap=True)


def panel(
    title: str,
    content: Any,
    *,
    description: str | None = None,
    actions: Iterable[Any] = (),
    icon: str | None = None,
) -> Any:
    """带标题的区块（比 ui.card 更紧凑，适合工具面板）。"""
    head: list[Any] = []
    title_row: list[Any] = []
    if icon:
        title_row.append(pz.icon(icon, size=14))
    title_row.append(ui.label(title, weight="semibold"))
    head.append(pz.flex(title_row, align="center", gap=6))
    if actions:
        head[0] = pz.flex(
            [pz.flex(title_row, align="center", gap=6), *actions],
            justify="space-between",
            align="center",
        )
    if description:
        head.append(hint(description))

    return pz.column([*head, content], spacing=8, width="fill")


def form_row(
    label: str,
    control: Any,
    *,
    description: str | None = None,
    vertical: bool = False,
) -> Any:
    return ui.field(label, control, description=description, vertical=vertical)


def number_input(
    value: str,
    on_input: Callable[[str], None],
    *,
    low: int,
    high: int,
    width: Any = "fill",
) -> Any:
    """整数输入：不拦截按键（拦截会让光标乱跳），保存时再夹到范围内。"""
    return ui.input(
        value,
        on_input,
        width=width,
        size="sm",
        mono=True,
        placeholder=f"{low}–{high}",
    )


def text_input(
    value: str,
    on_input: Callable[[str], None] | None,
    *,
    placeholder: str = "",
    secure: bool = False,
    mono: bool = False,
) -> Any:
    return ui.input(
        value,
        on_input,
        placeholder=placeholder,
        secure=secure,
        mono=mono,
        size="sm",
    )


def choice(
    options: Sequence[tuple[str, str]],
    value: str,
    on_select: Callable[[Any], None],
    *,
    width: Any = None,
) -> Any:
    """(值, 标签) 下拉。"""
    labels = [label for _key, label in options]
    current = dict(options).get(value, labels[0] if labels else "")
    return ui.select(
        labels,
        current,
        lambda picked: on_select(_key_of(options, str(picked))),
        width=width,
        size="sm",
    )


def _key_of(options: Sequence[tuple[str, str]], label: str) -> str:
    for key, text in options:
        if text == label:
            return key
    return label


def int_of(text: str, default: int, low: int, high: int) -> int:
    try:
        value = int(float(str(text).strip()))
    except (TypeError, ValueError):
        return default
    return max(low, min(value, high))


def split_lines(text: str) -> list[str]:
    return [line.strip() for line in str(text or "").replace("\r", "\n").split("\n") if line.strip()]


def join_lines(items: Iterable[str]) -> str:
    return "\n".join(str(item) for item in items)


__all__ = [
    "choice",
    "form_row",
    "hint",
    "int_of",
    "join_lines",
    "kind_badge",
    "number_input",
    "panel",
    "split_lines",
    "status_badge",
    "text_input",
]
