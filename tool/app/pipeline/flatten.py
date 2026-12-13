"""目录展平与类型分组。

原始资源常见形态：

    [画师名] 作品合集/
      ├── 001/
      │     ├── 1.jpg ... 30.jpg
      │     └── 更多资源.url        ← 广告
      ├── 002/
      │     └── 视频/
      │           └── a.mp4
      └── 自拍/
            └── b.jpg

目标形态（展平 + 保留类型文件夹）：

    [画师名] 作品合集/
      ├── 图片/  1.jpg ... 30.jpg  b.jpg   ← 默认或按扩展名归类
      └── 视频/  a.mp4

规则：
  1. 若路径上出现「保留目录名」（视频 / 自拍 / 套图 ...），该文件归入该类别，
     类别名原样保留，不继续下压。
  2. 否则按扩展名判断：图片→图片，视频→视频，都不匹配→其他。
  3. 目标重名时自动追加序号，绝不覆盖。
"""

from __future__ import annotations

import shutil
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from ..core.config import IMAGE_EXTENSIONS, VIDEO_EXTENSIONS
from ..core.natsort import natural_sorted, unique_path


@dataclass
class FlattenReport:
    """展平统计。"""

    moved: int = 0
    #: 类别 -> 文件数
    categories: dict[str, int] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)
    removed_dirs: list[Path] = field(default_factory=list)

    def summary(self) -> str:
        if not self.categories:
            return "无文件需展平"
        detail = "、".join(f"{name}({count})" for name, count in self.categories.items())
        return f"展平 {self.moved} 个文件 → {detail}"


def _detect_category(relative: Path, keep_dirs: list[str], fallback: str) -> str:
    """按路径上的保留目录名判断类别，找不到则按扩展名兜底。"""
    lowered_keep = {name.lower(): name for name in keep_dirs}

    # 从近到远找：离文件最近的目录名优先
    for part in reversed(relative.parts[:-1]):
        hit = lowered_keep.get(part.lower())
        if hit:
            return hit

    suffix = relative.suffix.lower()
    if suffix in VIDEO_EXTENSIONS:
        return "视频"
    if suffix in IMAGE_EXTENSIONS:
        return "图片"
    return fallback


def flatten(
    root: Path,
    *,
    keep_dirs: Iterable[str] = (),
    fallback_category: str = "其他",
    on_log: Callable[[str], None] | None = None,
) -> FlattenReport:
    """把多层嵌套展平，但保留类型类别目录。

    实现要点：先规划（算出每个文件的目标路径），再执行搬移。
    如果边遍历边搬移，会把刚搬走的目录又遍历到，导致死循环。
    """
    report = FlattenReport()
    keep = [name.strip() for name in keep_dirs if name.strip()]
    if not root.exists():
        return report

    # 收集所有文件（不包含即将成为类别的顶层目录本身）
    all_files = [p for p in root.rglob("*") if p.is_file()]
    if not all_files:
        return report

    # 规划阶段：源 -> 目标
    plan: list[tuple[Path, Path]] = []
    for source in all_files:
        relative = source.relative_to(root)
        if len(relative.parts) == 1:
            # 已经在根目录，看看要不要按扩展名归类
            category = _detect_category(relative, keep, fallback_category)
            target_dir = root / category
            if source.parent == target_dir:
                continue
            plan.append((source, target_dir / source.name))
            continue

        category = _detect_category(relative, keep, fallback_category)
        target_dir = root / category
        if source.parent == target_dir:
            continue
        plan.append((source, target_dir / source.name))

    # 执行阶段：同名冲突自动加序号
    for source, target in plan:
        if not source.exists():
            continue
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            final = target if not target.exists() else unique_path(target)
            shutil.move(str(source), str(final))
            report.moved += 1
            category = final.parent.name
            report.categories[category] = report.categories.get(category, 0) + 1
            if on_log:
                on_log(f"展平: {source.relative_to(root)} -> {final.relative_to(root)}")
        except OSError as exc:
            report.errors.append(f"{source.name}: {exc}")

    # 清掉搬空后残留的空目录（保留顶层类别目录）
    keep_set = {name.lower() for name in keep} | {fallback_category.lower(), "图片", "视频"}
    for directory in sorted(
        (p for p in root.rglob("*") if p.is_dir()),
        key=lambda p: len(p.parts),
        reverse=True,
    ):
        if directory == root or directory.parent != root and directory.name.lower() in keep_set:
            continue
        try:
            if not any(directory.iterdir()):
                directory.rmdir()
                report.removed_dirs.append(directory)
        except OSError:
            continue

    return report


def rename_sequence(
    root: Path,
    *,
    padding: int = 3,
    extensions: set[str] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> dict[str, int]:
    """在每个类别目录内，按自然顺序把文件重命名为连续序号。

    为什么必须先自然排序：`1.jpg 10.jpg 2.jpg` 的字典序会把 10 排到 2 前面，
    重命名后就再也对不上原始顺序了。

    返回 {相对目录: 重命名数量}。
    """
    result: dict[str, int] = {}
    if not root.exists():
        return result

    # 按目录分组处理，保证不同类别的序号互不干扰
    for directory in sorted(p for p in root.rglob("*") if p.is_dir()):
        files = [
            p
            for p in directory.iterdir()
            if p.is_file() and (extensions is None or p.suffix.lower() in extensions)
        ]
        if not files:
            continue

        ordered = natural_sorted(files)
        # 两阶段改名：先改成临时名，避免 A->B、B->C 时互相覆盖
        staged: list[tuple[Path, Path]] = []
        for index, source in enumerate(ordered, start=1):
            new_name = f"{str(index).zfill(max(1, padding))}{source.suffix.lower()}"
            staged.append((source, directory / new_name))

        for source, target in staged:
            if source == target:
                continue
            temp = source.with_name(f".__tmp_{source.name}")
            try:
                source.rename(temp)
            except OSError:
                continue
            staged_target = target
            # 目标可能已被别的文件占着，加序号兜底
            final = staged_target if not staged_target.exists() else unique_path(staged_target)
            try:
                temp.rename(final)
                result[str(directory.relative_to(root))] = (
                    result.get(str(directory.relative_to(root)), 0) + 1
                )
                if on_log:
                    on_log(f"重命名: {source.name} -> {final.name}")
            except OSError:
                # 失败就改回原名，不留 .__tmp_ 垃圾
                try:
                    temp.rename(source)
                except OSError:
                    pass

    return result
