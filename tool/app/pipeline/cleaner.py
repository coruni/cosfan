"""广告文件清理。

资源包里常见的广告：说明.txt、更多资源.url、加群.jpg、公众号二维码.png、
以及塞进每一层的 desktop.ini / Thumbs.db。

规则是「子串匹配 + 不区分大小写」，由用户在设置里维护。
匹配范围同时包含文件名和它所在的相对路径——因为有人把广告文件
统一放在 `更多资源请访问xxx/` 这种目录里。
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from ..core.natsort import sanitize_filename


@dataclass
class CleanReport:
    """清理统计。"""

    removed_files: list[Path] = field(default_factory=list)
    removed_dirs: list[Path] = field(default_factory=list)
    renamed_files: list[tuple[Path, Path]] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)

    @property
    def removed_count(self) -> int:
        return len(self.removed_files) + len(self.removed_dirs)

    def summary(self) -> str:
        parts = [f"删除 {len(self.removed_files)} 个文件"]
        if self.removed_dirs:
            parts.append(f"{len(self.removed_dirs)} 个目录")
        if self.renamed_files:
            parts.append(f"规范命名 {len(self.renamed_files)} 个")
        if self.errors:
            parts.append(f"{len(self.errors)} 个失败")
        return "，".join(parts)


def _normalize_patterns(patterns: Iterable[str]) -> list[str]:
    """去空、去重、统一小写。"""
    seen: set[str] = set()
    out: list[str] = []
    for pattern in patterns:
        text = pattern.strip().lower()
        if not text or text in seen:
            continue
        seen.add(text)
        out.append(text)
    return out


def matches(path: Path, root: Path, patterns: list[str]) -> bool:
    """文件名或相对路径命中任一规则即判定为广告。

    只看相对路径（不含 root 自身），避免工作目录名里恰好含规则词导致全删。
    """
    try:
        relative = path.relative_to(root)
    except ValueError:
        relative = Path(path.name)

    haystack = f"{path.name}\n{relative.as_posix()}".lower()
    return any(pattern in haystack for pattern in patterns)


def clean_ads(
    root: Path,
    patterns: Iterable[str],
    *,
    prune_empty_dirs: bool = True,
    on_removed: Callable[[Path], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> CleanReport:
    """删除广告文件，可选清理空目录。

    先删目录再删文件是错的（删完目录文件也没了），所以顺序是：
    1. 收集所有命中规则的路径；
    2. 从最深的开始删，避免删父目录导致子路径失效；
    3. 最后自底向上清理空目录。
    """
    report = CleanReport()
    normalized = _normalize_patterns(patterns)
    if not normalized or not root.exists():
        return report

    # 收集命中项，按深度降序处理
    hits: list[Path] = []
    for path in root.rglob("*"):
        if matches(path, root, normalized):
            hits.append(path)

    hits.sort(key=lambda p: len(p.parts), reverse=True)

    for path in hits:
        if not path.exists():
            continue
        try:
            if path.is_dir():
                # 只删空目录：里面若有「非广告」文件就跳过，宁可留下也不误删资源。
                if any(path.iterdir()):
                    continue
                path.rmdir()
                report.removed_dirs.append(path)
                if on_removed:
                    on_removed(path)
                if on_log:
                    on_log(f"删除广告目录: {path.relative_to(root)}")
            else:
                path.unlink()
                report.removed_files.append(path)
                if on_removed:
                    on_removed(path)
                if on_log:
                    on_log(f"删除广告文件: {path.relative_to(root)}")
        except OSError as exc:
            report.errors.append(f"{path.name}: {exc}")

    if prune_empty_dirs:
        report.removed_dirs.extend(_prune_empty(root, on_log))

    return report


def _prune_empty(root: Path, on_log: Callable[[str], None] | None = None) -> list[Path]:
    """自底向上删除空目录，返回被删列表。"""
    removed: list[Path] = []
    # 多轮扫描：删掉一层空目录后，父目录可能也空了
    for _ in range(10):
        empty = [p for p in root.rglob("*") if p.is_dir() and not any(p.iterdir())]
        if not empty:
            break
        for directory in sorted(empty, key=lambda p: len(p.parts), reverse=True):
            try:
                directory.rmdir()
                removed.append(directory)
                if on_log:
                    on_log(f"清理空目录: {directory.relative_to(root)}")
            except OSError:
                continue
    return removed


def normalize_names(
    root: Path,
    *,
    on_renamed: Callable[[Path, Path], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> list[tuple[Path, Path]]:
    """把含非法字符/异常空白的文件名规范化。

    只改名不改目录结构；重名时自动加后缀。
    """
    renamed: list[tuple[Path, Path]] = []

    for path in sorted(root.rglob("*"), key=lambda p: len(p.parts), reverse=True):
        if not path.is_file():
            continue
        safe = sanitize_filename(path.name)
        if safe == path.name:
            continue

        target = path.with_name(safe)
        if target.exists():
            stem, suffix = target.stem, target.suffix
            index = 1
            while target.exists():
                target = path.with_name(f"{stem}({index}){suffix}")
                index += 1

        try:
            path.rename(target)
            renamed.append((path, target))
            if on_renamed:
                on_renamed(path, target)
            if on_log:
                on_log(f"规范文件名: {path.name} -> {target.name}")
        except OSError:
            continue

    return renamed
