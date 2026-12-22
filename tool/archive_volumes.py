"""Recognize and collect archive volumes that share a directory."""

from dataclasses import dataclass
import os
from pathlib import Path
import re


@dataclass(frozen=True)
class ArchiveVolumes:
    name: str
    first: Path
    files: tuple[Path, ...]
    #: Numbered ZIP files such as movie.01.zip are independent archives that
    #: must all be extracted into the same workspace. Native split volumes
    #: such as movie.zip.001 are opened through their first volume only.
    independent: bool = False


def volume_member(name):
    """Return (format, base name, volume number) for a volume or legacy primary."""
    match = re.fullmatch(r"(.+?)[ ._-](\d{2,})\.(zip|7z)", name, re.IGNORECASE)
    if match:
        return match[3].lower() + "-numbered-archives", match[1], int(match[2])
    match = re.fullmatch(r"(.+)\.part(\d+)\.(zip|7z)", name, re.IGNORECASE)
    if match:
        return match[3].lower() + "-numbered-archives", match[1], int(match[2])
    match = re.fullmatch(r"(.+)\.(7z|zip)\.(\d{3,})", name, re.IGNORECASE)
    if match:
        return match[2].lower() + "-numbered", match[1], int(match[3])
    match = re.fullmatch(r"(.+)\.part(\d+)\.rar", name, re.IGNORECASE)
    if match:
        return "rar-part", match[1], int(match[2])
    match = re.fullmatch(r"(.+)\.([rz])(\d{2,})", name, re.IGNORECASE)
    if match:
        extension = match[2].lower()
        number = int(match[3]) + (1 if extension == "r" else 0)
        return ("rar-legacy" if extension == "r" else "zip-legacy"), match[1], number
    match = re.fullmatch(r"(.+)\.(zip|rar)", name, re.IGNORECASE)
    if match:
        return match[2].lower() + "-legacy", match[1], 0
    return None


def input_key(path):
    """A queue key shared by every volume, even if the primary volume is missing."""
    path = Path(path).resolve()
    member = volume_member(path.name) if not path.is_dir() else None
    if member:
        family, name, _ = member
        return os.path.normcase(str(path.parent)), family, name.casefold()
    return (os.path.normcase(str(path)),)


def discover_volumes(path):
    """Find the extraction entry and its siblings, or return None for a single archive."""
    path = Path(path)
    member = volume_member(path.name)
    if path.is_dir() or member is None:
        return None

    family, name, selected_number = member
    parts = {}
    for sibling in path.parent.iterdir():
        if not sibling.is_file():
            continue
        candidate = volume_member(sibling.name)
        if candidate is None or candidate[0] != family or candidate[1].casefold() != name.casefold():
            continue
        number = candidate[2]
        if number in parts:
            raise ValueError(f"分卷编号重复：{parts[number].name}、{sibling.name}")
        parts[number] = sibling

    legacy = family.endswith("-legacy")
    if legacy and selected_number == 0 and len(parts) == 1:
        return None
    # A lone ``movie 2024.zip`` is an ordinary archive, not volume 2024 of a
    # split set. Numbered archive groups only become a group when siblings exist.
    if family.endswith("-numbered-archives") and len(parts) == 1:
        return None
    first_number = 0 if legacy else 1
    primary = parts.get(first_number)
    if primary is None:
        raise ValueError(f"未找到首卷：{path.name}，请把首卷和其余分卷放在同一目录。")
    ordered = sorted(parts)
    for expected, actual in enumerate(ordered, first_number):
        if expected != actual:
            raise ValueError(f"分卷编号不连续：{name} 缺少第 {expected} 卷。")
    independent = family.endswith("-numbered-archives")
    return ArchiveVolumes(
        volume_member(primary.name)[1], primary,
        tuple(parts[n] for n in ordered), independent=independent,
    )
