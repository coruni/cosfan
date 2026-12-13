"""自然排序与文件名安全处理。

为什么需要：资源里的图片常是 `1.jpg 2.jpg ... 10.jpg 11.jpg`，
按字典序排会变成 `1, 10, 11, 2, 3...`，重命名成序号后就彻底乱套。
必须先按「人类直觉」排序（数字段当整数比），再赋序号。
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path

#: 连续数字（含小数/版本号里的小数点不做特殊处理，保持段内数字）
_NUM_RE = re.compile(r"(\d+)")

#: Windows 非法字符。Linux 上虽允许，但打包后可能在 Windows 解压失败，统一清掉。
_ILLEGAL = re.compile(r'[<>:"/\\|?*\x00-\x1f]')

#: 保留设备名（Windows）
_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


def natural_key(text: str) -> tuple:
    """把字符串切成「文本/数字」交替的片段，供 sort(key=...) 使用。

    例子：
        ["2.jpg", "10.jpg"] -> 2 排在 10 前面
        ["第1话", "第10话"] -> 1 排在 10 前面
    字母统一小写，避免 A/a 混排时顺序随平台变化。
    """
    parts: list[object] = []
    for chunk in _NUM_RE.split(text):
        if chunk.isdigit():
            # 前导零不影响数值比较，但同值时短名字优先
            parts.append((1, int(chunk), len(chunk)))
        else:
            parts.append((0, chunk.lower(), 0))
    return tuple(parts)


def natural_sorted(items: list[Path], key=lambda p: p.name) -> list[Path]:
    """对路径列表做自然排序。"""
    return sorted(items, key=lambda item: natural_key(key(item)))


def sanitize_filename(name: str, *, replacement: str = "_", max_length: int = 180) -> str:
    """清理文件名中的非法字符，保留扩展名结构。

    - 去掉 Windows 非法字符
    - 折叠连续空白
    - 去掉首尾的点和空格（Windows 上会导致文件不可创建）
    - 规避 CON/NUL 等设备名
    """
    name = unicodedata.normalize("NFC", name)
    name = _ILLEGAL.sub(replacement, name)
    name = re.sub(r"\s+", " ", name).strip(" .")

    stem, dot, suffix = name.rpartition(".")
    if not dot:
        stem, suffix = name, ""
    stem = stem.strip(" .")
    suffix = suffix.strip(" .")

    # 设备名规避：CON -> CON_
    if stem.upper() in _RESERVED:
        stem = f"{stem}_"

    if len(stem) > max_length:
        stem = stem[:max_length].rstrip(" .")

    return f"{stem}.{suffix}" if suffix else stem


def unique_path(path: Path) -> Path:
    """目标已存在时追加 (1)(2)... 直到不冲突。"""
    if not path.exists():
        return path
    stem, suffix = path.stem, path.suffix
    for index in range(1, 10_000):
        candidate = path.with_name(f"{stem}({index}){suffix}")
        if not candidate.exists():
            return candidate
    raise FileExistsError(f"无法为 {path.name} 找到不冲突的文件名")


def is_image(path: Path, extensions: set[str]) -> bool:
    return path.suffix.lower() in extensions


def is_video(path: Path, extensions: set[str]) -> bool:
    return path.suffix.lower() in extensions


def relative_depth(path: Path, root: Path) -> int:
    """文件相对 root 的目录层数（root 下直接放文件为 0）。"""
    try:
        return len(path.relative_to(root).parts) - 1
    except ValueError:
        return 0
