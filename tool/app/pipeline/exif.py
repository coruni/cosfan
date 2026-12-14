"""EXIF 元数据：读取、清除、方向纠正。

为什么单独做一层：
    发布到站点的预览图如果带着 GPS、机型、软件串，等于把拍摄者的位置和
    设备指纹公开；采集来的原图也常被网盘推广塞进 IPTC 注释。这类信息
    对作品本身没有任何价值，却会跟着文件一路传到站点和下载包里。

清除用**字节级手术**，不重新编码：
    - JPEG 摘掉 APP1(EXIF)、APP13(IPTC)、COM(注释) 段
    - PNG 摘掉 eXIf / tEXt / iTXt / zTXt 块
    - WebP 摘掉 EXIF / XMP 块
像素数据一个字节都不动，所以没有画质损失，量化表、色度抽样也都原样保留。

两种清除力度：
    strip  全部清除（默认）
    gps    只移除定位信息，其余 EXIF（机型、拍摄时间）保留；靠 Pillow
           重写 APP1 段实现，同样不碰像素
"""

from __future__ import annotations

import os
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

from ..core.process import CancelToken, Cancelled

#: 处理方式：(配置值, 界面标签)
MODES: list[tuple[str, str]] = [
    ("strip", "全部清除（EXIF / IPTC / 注释）"),
    ("gps", "只清除定位信息"),
    ("keep", "原样保留（只做统计）"),
]
MODE_KEYS: list[str] = [key for key, _ in MODES]

#: 能安全处理的格式；其余格式不动，只在日志里记一笔
SUPPORTED = {".jpg", ".jpeg", ".png", ".webp"}

#: EXIF / TIFF 标签
TAG_ORIENTATION = 0x0112
TAG_MAKE = 0x010F
TAG_MODEL = 0x0110
TAG_SOFTWARE = 0x0131
TAG_DATETIME = 0x0132
TAG_EXIF_IFD = 0x8769
TAG_DATETIME_ORIGINAL = 0x9003
TAG_GPS = 0x8825

_EXIF_PREFIX = b"Exif\x00\x00"
_XMP_PREFIX = b"http://ns.adobe.com/xap/1.0/\x00"

#: EXIF Orientation → ffmpeg 滤镜。1 是正常，2..8 各对应一种翻/转。
_ORIENTATION_FILTER: dict[int, str] = {
    2: "hflip",
    3: "hflip,vflip",
    4: "vflip",
    5: "transpose=0",
    6: "transpose=1",
    7: "transpose=3",
    8: "transpose=2",
}


# --------------------------------------------------------------------------- 读取


@dataclass
class ExifInfo:
    """一张图的元数据摘要。"""

    orientation: int = 1
    make: str = ""
    model: str = ""
    software: str = ""
    taken_at: str = ""
    has_gps: bool = False

    @property
    def camera(self) -> str:
        return " ".join(part for part in (self.make, self.model) if part).strip()


def has_pillow() -> bool:
    try:
        import PIL  # noqa: F401
    except ImportError:
        return False
    return True


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "ignore").strip("\x00 ").strip()
    return str(value).replace("\x00", "").strip()


def _info_of(exif: object) -> ExifInfo:
    info = ExifInfo()

    def get(tag: int, default: object = None) -> object:
        try:
            return exif.get(tag, default)  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 - 坏 EXIF 不该中断整批
            return default

    try:
        info.orientation = int(get(TAG_ORIENTATION, 1) or 1)
    except (TypeError, ValueError):
        info.orientation = 1
    if info.orientation not in _ORIENTATION_FILTER and info.orientation != 1:
        info.orientation = 1

    info.make = _text(get(TAG_MAKE))
    info.model = _text(get(TAG_MODEL))
    info.software = _text(get(TAG_SOFTWARE))
    info.taken_at = _text(get(TAG_DATETIME) or "")

    try:
        sub = exif.get_ifd(TAG_EXIF_IFD) or {}  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001
        sub = {}
    if isinstance(sub, dict):
        original = _text(sub.get(TAG_DATETIME_ORIGINAL) or "")
        if original:
            info.taken_at = original

    try:
        gps = exif.get_ifd(TAG_GPS) or {}  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001
        gps = {}
    info.has_gps = bool(gps) if isinstance(gps, dict) else False
    return info


def read_info(path: Path) -> ExifInfo:
    """读元数据摘要；只解析文件头，不解码像素。"""
    if path.suffix.lower() not in SUPPORTED or not has_pillow():
        return ExifInfo()
    try:
        import warnings

        from PIL import Image

        with warnings.catch_warnings():
            # 采集来的图里 EXIF 残缺很常见，Pillow 会逐张 warning，压掉
            warnings.simplefilter("ignore")
            with Image.open(path) as image:
                return _info_of(image.getexif())
    except Exception:  # noqa: BLE001 - 损坏/半截文件按「没有 EXIF」处理
        return ExifInfo()


def orientation_of(path: Path) -> int:
    """取方向标记，供 ffmpeg 转正；读不到就是 1。"""
    return read_info(path).orientation


def transpose_filter(orientation: int) -> str:
    """方向标记 → ffmpeg 滤镜串（1 返回空串）。"""
    return _ORIENTATION_FILTER.get(int(orientation or 1), "")


# --------------------------------------------------------------------------- 结果


def _short_date(value: str) -> str:
    """EXIF 的时间是 ``2024:05:01 10:00:00``，冒号分隔不适合直接展示。"""
    text = str(value or "").strip()[:10]
    return text.replace(":", "-") if text.count(":") == 2 else text


@dataclass
class ExifReport:
    """一次扫描/清理的统计。"""

    mode: str = "strip"
    scanned: int = 0
    cleaned: int = 0
    gps: int = 0
    unsupported: int = 0
    failed: int = 0
    cameras: Counter = field(default_factory=Counter)
    taken: list[str] = field(default_factory=list)

    def summary(self) -> str:
        parts: list[str] = []
        if self.scanned:
            parts.append(f"检查 {self.scanned} 张")
        if self.mode == "keep":
            if self.gps:
                parts.append(f"{self.gps} 张带定位（未清除）")
            elif self.scanned:
                parts.append("未发现定位信息")
        elif self.cleaned:
            parts.append(f"清理 {self.cleaned} 张")
        elif self.scanned:
            parts.append("本就干净")
        if self.gps and self.mode != "keep":
            parts.append(f"移除定位 {self.gps} 张")
        top = self.cameras.most_common(2)
        if top:
            parts.append("机型 " + "、".join(f"{name}×{count}" for name, count in top))
        dates = sorted(value for value in self.taken if value)
        if dates:
            first, last = _short_date(dates[0]), _short_date(dates[-1])
            parts.append(f"拍摄 {first if first == last else f'{first}…{last}'}")
        if self.unsupported:
            parts.append(f"{self.unsupported} 张格式不支持")
        if self.failed:
            parts.append(f"{self.failed} 张失败")
        return "，".join(parts) or "没有可处理的图片"


# --------------------------------------------------------------------------- 清理


def _write_atomic(path: Path, payload: bytes) -> None:
    """先写临时文件再替换，保持修改时间不变。"""
    try:
        stat = path.stat()
    except OSError:
        stat = None
    temp = path.with_name(path.name + ".exif-tmp")
    temp.write_bytes(payload)
    os.replace(temp, path)
    if stat is not None:
        try:
            os.utime(path, (stat.st_atime, stat.st_mtime))
        except OSError:
            pass


def _exif_without_gps(path: Path) -> bytes | None:
    """重写 EXIF 段：去掉 GPS IFD，其余标签保留。失败返回 None。"""
    if not has_pillow():
        return None
    try:
        import warnings

        from PIL import Image

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            with Image.open(path) as image:
                exif = image.getexif()
                if not exif or TAG_GPS not in exif:
                    return None
                del exif[TAG_GPS]
                tiff = exif.tobytes()
    except Exception:  # noqa: BLE001
        return None
    if not tiff:
        return None
    return _EXIF_PREFIX + tiff


def _rewrite_jpeg(
    data: bytes, *, drop_all: bool, replace_exif: bytes | None
) -> bytes | None:
    """按段重写 JPEG；没有任何改动时返回 None。"""
    if data[:2] != b"\xff\xd8":
        return None

    out = bytearray(data[:2])
    total = len(data)
    index = 2
    changed = False

    while index + 1 < total:
        if data[index] != 0xFF:
            break  # 结构不合预期：剩余字节原样接上，绝不误删
        marker = data[index + 1]
        if marker == 0xFF:  # 填充
            index += 1
            continue
        if marker == 0x01 or 0xD0 <= marker <= 0xD8:
            out += data[index : index + 2]
            index += 2
            continue
        if marker == 0xDA:  # SOS 之后是熵编码数据
            out += data[index:]
            index = total
            break
        if index + 4 > total:
            break
        length = int.from_bytes(data[index + 2 : index + 4], "big")
        end = index + 2 + length
        if length < 2 or end > total:
            break
        payload = data[index + 4 : end]

        is_exif = marker == 0xE1 and payload.startswith(_EXIF_PREFIX)
        is_xmp = marker == 0xE1 and payload.startswith(_XMP_PREFIX)

        if is_exif and replace_exif is not None:
            out += b"\xff\xe1" + (len(replace_exif) + 2).to_bytes(2, "big") + replace_exif
            changed = True
        elif is_exif or (drop_all and (is_xmp or marker in (0xED, 0xFE))):
            changed = True
        else:
            out += data[index:end]
        index = end

    if index < total:
        out += data[index:]
    return bytes(out) if changed else None


def _rewrite_png(data: bytes, *, drop_all: bool) -> bytes | None:
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    drop_types = {b"eXIf"}
    if drop_all:
        drop_types |= {b"tEXt", b"iTXt", b"zTXt", b"tIME"}

    out = bytearray(data[:8])
    total = len(data)
    index = 8
    changed = False
    while index + 8 <= total:
        length = int.from_bytes(data[index : index + 4], "big")
        ctype = data[index + 4 : index + 8]
        end = index + 12 + length
        if end > total:
            return None
        if ctype in drop_types:
            changed = True
        else:
            out += data[index:end]
        index = end
        if ctype == b"IEND":
            break
    if index < total:
        out += data[index:]
    return bytes(out) if changed else None


def _rewrite_webp(data: bytes, *, drop_all: bool) -> bytes | None:
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        return None
    drop_fourcc = {b"EXIF"}
    if drop_all:
        drop_fourcc.add(b"XMP ")

    body = bytearray(b"WEBP")
    total = len(data)
    index = 12
    changed = False
    while index + 8 <= total:
        fourcc = data[index : index + 4]
        size = int.from_bytes(data[index + 4 : index + 8], "little")
        end = index + 8 + size + (size & 1)
        if end > total:
            return None
        if fourcc in drop_fourcc:
            changed = True
        else:
            body += data[index:end]
        index = end
    if not changed:
        return None
    if index < total:
        body += data[index:]
    return b"RIFF" + len(body).to_bytes(4, "little") + bytes(body)


def clean_file(path: Path, *, mode: str = "strip") -> str:
    """清理单个文件。返回 ``cleaned`` / ``noop`` / ``unsupported`` / ``error``。"""
    suffix = path.suffix.lower()
    if suffix not in SUPPORTED:
        return "unsupported"
    try:
        data = path.read_bytes()
    except OSError:
        return "error"

    if suffix in (".jpg", ".jpeg"):
        replace = None
        if mode == "gps":
            replace = _exif_without_gps(path)
            if replace is None:
                return "noop"  # 没有 EXIF，或本来就没有定位信息
        out = _rewrite_jpeg(data, drop_all=mode == "strip", replace_exif=replace)
    elif suffix == ".png":
        out = _rewrite_png(data, drop_all=mode == "strip")
    else:
        out = _rewrite_webp(data, drop_all=mode == "strip")

    if out is None:
        return "noop"
    try:
        _write_atomic(path, out)
    except OSError:
        return "error"
    return "cleaned"


# --------------------------------------------------------------------------- 批量


def find_images(root: Path) -> list[Path]:
    """递归列出候选图片，按路径排序保证结果稳定。"""
    out: list[Path] = []
    for path in root.rglob("*"):
        if path.is_file() and not path.name.startswith("."):
            if path.suffix.lower() in SUPPORTED:
                out.append(path)
    out.sort(key=lambda p: str(p).lower())
    return out


def _batches(items: list[Path], size: int = 64) -> Iterable[list[Path]]:
    for start in range(0, len(items), size):
        yield items[start : start + size]


def process_tree(
    root: Path,
    *,
    mode: str = "strip",
    cancel: CancelToken | None = None,
    on_log: Callable[[str], None] | None = None,
    on_progress: Callable[[int, int], None] | None = None,
) -> ExifReport:
    """扫描并清理整棵目录树。

    ``mode='keep'`` 时只统计不改文件——「原样保留」也应该让用户看见
    这批图里到底带着什么，否则关掉清理就成了黑箱。
    """
    mode = mode if mode in MODE_KEYS else "strip"
    report = ExifReport(mode=mode)

    if not root.exists():
        return report

    images = find_images(root)
    if not images:
        return report

    effective = mode
    if mode == "gps" and not has_pillow():
        if on_log:
            on_log("未安装 Pillow，无法只清除定位信息，改为清除全部 EXIF")
        effective = "strip"

    total = len(images)
    for position, path in enumerate(images, start=1):
        if cancel is not None:
            cancel.raise_if_cancelled()
        info = read_info(path)
        report.scanned += 1
        if info.camera:
            report.cameras[info.camera] += 1
        if info.taken_at:
            report.taken.append(info.taken_at)
        if info.has_gps:
            report.gps += 1

        if effective != "keep":
            status = clean_file(path, mode=effective)
            if status == "cleaned":
                report.cleaned += 1
                if info.has_gps and on_log:
                    on_log(f"已移除定位信息: {path.name}")
            elif status == "error":
                report.failed += 1
                if on_log:
                    on_log(f"元数据清理失败: {path.name}")
            elif status == "unsupported":
                report.unsupported += 1

        if on_progress is not None and (position % 20 == 0 or position == total):
            on_progress(position, total)

    if on_log:
        if report.gps and effective == "keep":
            on_log(f"注意：{report.gps} 张图带定位信息，当前设置为原样保留")
        elif effective == "keep":
            on_log("EXIF 原样保留，仅做统计")
    return report


__all__ = [
    "MODES",
    "MODE_KEYS",
    "SUPPORTED",
    "ExifInfo",
    "ExifReport",
    "clean_file",
    "find_images",
    "has_pillow",
    "orientation_of",
    "process_tree",
    "read_info",
    "transpose_filter",
]
