"""图片转 AVIF。

为什么放在打包之后：打包用的是**原图**（收藏者要的就是原图质量），
而站点上只需要能快速加载的预览图。两者互不影响，
所以这里把 avif 输出到独立目录，绝不覆盖源文件。

编码参数说明：
    -c:v libaom-av1 -still-picture 1   静态图 AVIF 的标准写法
    -crf 30                            画质/体积的平衡点，肉眼几乎无损
    -b:v 0                             交给 CRF 做恒定质量，避免码率干扰
    scale=...:force_original_aspect_ratio=decrease
                                       等比缩到不超过 MAX_SIZE，绝不放大
    -map_metadata -1                   预览图不携带任何元数据（GPS / 机型 /
                                       软件串都不该出现在公开站点上）
    transpose=...                      手机竖拍靠 EXIF 方向标记，不纠正会横躺

元数据与方向都交给 `pipeline/exif.py`，这里只负责把结论翻成 ffmpeg 参数。
"""

from __future__ import annotations

import shutil
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from ..core.binaries import require_ffmpeg
from ..core.process import CancelToken, Cancelled, run
from . import exif

#: 能安全转 avif 的静态图格式
CONVERTIBLE = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff", ".heic"}

#: 直接复制、不参与编码的格式（动图转 avif 会丢帧）
PASSTHROUGH = {".gif", ".avif"}


@dataclass
class AvifResult:
    """一次 avif 转换的结果。"""

    ok: bool
    message: str = ""
    output_dir: Path | None = None
    converted: int = 0
    skipped: int = 0
    failed: int = 0
    images: list[Path] = field(default_factory=list)
    total_bytes_before: int = 0
    total_bytes_after: int = 0

    def summary(self) -> str:
        if not self.ok:
            return self.message
        parts = [f"{self.converted} 张转 avif"]
        if self.skipped:
            parts.append(f"{self.skipped} 张跳过")
        if self.failed:
            parts.append(f"{self.failed} 张失败")
        if self.total_bytes_before and self.total_bytes_after:
            saved = 1 - self.total_bytes_after / max(1, self.total_bytes_before)
            if saved > 0:
                parts.append(f"体积 -{saved * 100:.0f}%")
        return "，".join(parts)


def _filter_chain(max_size: int, orientation: int = 1) -> str:
    """等比缩放表达式（必要时前面先按 EXIF 方向转正）。

    逗号要转义：filtergraph 用逗号分隔滤镜，函数参数里的逗号不转义会被截断。
    """
    scale = (
        f"scale=min({max_size}\\,iw):min({max_size}\\,ih)"
        ":force_original_aspect_ratio=decrease"
    )
    transpose = exif.transpose_filter(orientation)
    return f"{transpose},{scale}" if transpose else scale


def _encode_one(
    ffmpeg: str,
    source: Path,
    target: Path,
    *,
    max_size: int,
    crf: int,
    speed: int,
    cancel: CancelToken | None,
    orientation: int = 1,
    strip_metadata: bool = True,
) -> tuple[bool, str]:
    """编码单张图。返回 (成功, 失败原因)。"""
    if cancel is not None:
        cancel.raise_if_cancelled()

    target.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg,
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(source),
        "-vf",
        _filter_chain(max_size, orientation),
        # 预览图对外公开：元数据一律不带到输出里
        "-map_metadata",
        "-1" if strip_metadata else "0",
        "-c:v",
        "libaom-av1",
        "-still-picture",
        "1",
        "-crf",
        str(crf),
        "-b:v",
        "0",
        # libaom 默认速度 0（最慢）。实测 speed 6 比 0 快约 20 倍，
        # 体积只大两成——批量转几百张时这个取舍很划算。
        "-cpu-used",
        str(speed),
        "-row-mt",
        "1",
        "-f",
        "avif",
        str(target),
    ]
    try:
        result = run(cmd, cancel=cancel, check=False)
    except Cancelled:
        raise
    except Exception as exc:  # noqa: BLE001 - 单张失败不该中断整批
        return False, str(exc)[:120]

    if result.returncode != 0 or not target.exists() or target.stat().st_size == 0:
        reason = (result.stderr or result.stdout or "").strip().splitlines()
        return False, (reason[-1][:120] if reason else f"退出码 {result.returncode}")
    return True, ""


def find_images(root: Path) -> list[Path]:
    """列出可处理的图片（递归，跳过隐藏文件）。"""
    out: list[Path] = []
    for path in root.rglob("*"):
        if not path.is_file() or path.name.startswith("."):
            continue
        suffix = path.suffix.lower()
        if suffix in CONVERTIBLE or suffix in PASSTHROUGH:
            out.append(path)
    out.sort(key=lambda p: str(p.relative_to(root)).lower())
    return out


def compress_to_avif(
    source_dir: Path,
    output_dir: Path,
    *,
    max_size: int = 1920,
    crf: int = 30,
    speed: int = 6,
    workers: int = 4,
    rotate: bool = True,
    strip_metadata: bool = True,
    cancel: CancelToken | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> AvifResult:
    """把 source_dir 下的图片批量转成 avif，写到 output_dir（保持目录结构）。

    单张失败只记数并继续：一张坏图不该让整份资源报废。
    """
    if not source_dir.exists():
        return AvifResult(ok=False, message=f"源目录不存在: {source_dir}")

    images = find_images(source_dir)
    if not images:
        return AvifResult(ok=False, message="没有找到可转换的图片")

    try:
        ffmpeg = require_ffmpeg().path
    except Exception as exc:  # noqa: BLE001
        return AvifResult(ok=False, message=f"缺少 ffmpeg: {exc}")

    output_dir.mkdir(parents=True, exist_ok=True)

    result = AvifResult(ok=True, output_dir=output_dir)
    total = len(images)
    done = 0
    max_size = max(320, min(int(max_size), 8192))
    crf = max(0, min(int(crf), 63))
    speed = max(0, min(int(speed), 8))
    # libaom 单帧也很吃 CPU，线程数超过物理核没收益
    workers = max(1, min(int(workers), 8))

    if on_log:
        on_log(
            f"开始转 avif：{total} 张，长边上限 {max_size}px，CRF {crf}，{workers} 线程"
            + ("，按 EXIF 方向纠正" if rotate else "")
            + ("，清除元数据" if strip_metadata else "")
        )

    def handle(path: Path) -> tuple[Path, int, int, bool, str]:
        relative = path.relative_to(source_dir)
        suffix = path.suffix.lower()
        before = path.stat().st_size

        if suffix in PASSTHROUGH:
            target = output_dir / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)
            return target, before, target.stat().st_size, True, "skip"

        target = (output_dir / relative).with_suffix(".avif")
        ok, reason = _encode_one(
            ffmpeg,
            path,
            target,
            max_size=max_size,
            crf=crf,
            speed=speed,
            cancel=cancel,
            orientation=exif.orientation_of(path) if rotate else 1,
            strip_metadata=strip_metadata,
        )
        after = target.stat().st_size if ok and target.exists() else 0
        return target, before, after, ok, reason

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(handle, path): path for path in images}
        try:
            for future in as_completed(futures):
                path = futures[future]
                try:
                    target, before, after, ok, reason = future.result()
                except Cancelled:
                    raise
                except Exception as exc:  # noqa: BLE001
                    result.failed += 1
                    if on_log:
                        on_log(f"转换失败 {path.name}: {exc}"[:160])
                    done += 1
                    continue

                done += 1
                if ok and reason == "skip":
                    result.skipped += 1
                    result.images.append(target)
                elif ok:
                    result.converted += 1
                    result.images.append(target)
                    result.total_bytes_before += before
                    result.total_bytes_after += after
                else:
                    result.failed += 1
                    if on_log:
                        on_log(f"转换失败 {path.name}: {reason}"[:160])

                if on_progress:
                    on_progress(done, total)
        except Cancelled:
            for future in futures:
                future.cancel()
            raise

    # 稳定排序：后续上传与图集顺序都依赖它
    result.images.sort(key=lambda p: str(p.relative_to(output_dir)).lower())

    if result.converted == 0 and result.failed and not result.skipped:
        result.ok = False
        result.message = f"{result.failed} 张全部转换失败"

    return result
