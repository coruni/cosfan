"""双段打包：7z(zstd) 内层 + lz4 外层 → `xxxxx.7z.lz4`。

为什么两段：
    内层 7z 负责「打包 + 加密 + zstd 高压缩」，能保护文件名和内容；
    外层 lz4 负责「快速封装」，很多分发场景要求 .lz4 后缀，
    且 lz4 解压速度极快，外层解封几乎不占时间。

密码只能加在内层：
    lz4 是纯压缩算法，标准 LZ4 帧不含加密字段。所以 .lz4 外壳是明文，
    但里面的 .7z 是加密的——不知道密码就只能拿到一堆密文。
    这一点会在产物的 README 里说明，避免用户误以为外壳也被加密。
"""

from __future__ import annotations

import shutil
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from ..core.natsort import sanitize_filename
from ..core.process import CancelToken, human_size
from . import sevenzip

#: 产物的双后缀
OUTPUT_SUFFIX = ".7z.lz4"


@dataclass
class PackResult:
    """打包结果。"""

    ok: bool
    archive: Path | None = None
    inner_archive: Path | None = None
    size: int = 0
    message: str = ""

    def summary(self) -> str:
        if not self.ok:
            return self.message
        assert self.archive is not None
        return f"{self.archive.name} ({human_size(self.size)})"


def output_name(source_name: str) -> str:
    """由源目录名推导产物名。

    `[画师] 作品` -> `[画师] 作品.7z.lz4`
    已带 .7z / .lz4 后缀的先剥掉，避免 `xxx.7z.7z.lz4`。
    """
    name = source_name
    for suffix in (".lz4", ".7z"):
        if name.lower().endswith(suffix):
            name = name[: -len(suffix)]
    name = sanitize_filename(name)
    return f"{name}{OUTPUT_SUFFIX}"


def pack(
    source: Path,
    *,
    output_dir: Path,
    name: str | None = None,
    password: str = "",
    encrypt_header: bool = True,
    zstd_level: int = 12,
    lz4_level: int = 12,
    keep_inner: bool = False,
    cancel: CancelToken | None = None,
    on_stage: Callable[[str], None] | None = None,
    on_progress: Callable[[int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> PackResult:
    """把 source 目录打成 `<name>.7z.lz4`。

    name 用于覆盖产物名：输入是 `某某.7z` 时，解压出的顶层目录可能叫别的
    （甚至就叫「新建文件夹」），这时应该沿用用户给的那个名字。

    keep_inner=True 时保留中间的 .7z（调试用，正常应删掉省空间）。
    """
    if not source.exists():
        return PackResult(ok=False, message=f"源路径不存在: {source}")
    if source.is_file():
        return PackResult(ok=False, message="打包源必须是目录")

    output_dir.mkdir(parents=True, exist_ok=True)
    final_path = output_dir / output_name(name or source.name)

    # 中间产物放在输出目录，避免污染源目录
    inner_path = output_dir / f"{final_path.name[:-len('.lz4')]}"

    # 上一次的残留必须先删掉：
    # `7z a` 遇到已存在的压缩包是「追加/更新」而不是覆盖，
    # 对 .lz4 这种单流格式会直接失败，表现为「同名作品第二次跑就打包不了」。
    for stale in (inner_path, final_path):
        if stale.exists():
            try:
                stale.unlink()
            except OSError as exc:
                return PackResult(ok=False, message=f"无法覆盖已存在的产物 {stale.name}: {exc}")

    try:
        # 第一段：7z + zstd
        if on_stage:
            on_stage("正在 7z+zstd 压缩")
        sevenzip.compress_zstd(
            source,
            inner_path,
            password=password,
            encrypt_header=encrypt_header,
            level=zstd_level,
            cancel=cancel,
            on_progress=on_progress,
            on_log=on_log,
        )

        # 第二段：lz4 封装
        if on_stage:
            on_stage("正在 lz4 封装")
        sevenzip.compress_lz4(
            inner_path,
            final_path,
            level=lz4_level,
            cancel=cancel,
            on_progress=on_progress,
            on_log=on_log,
        )

        size = final_path.stat().st_size if final_path.exists() else 0
        return PackResult(ok=True, archive=final_path, inner_archive=inner_path, size=size)

    except Exception as exc:  # noqa: BLE001 - 打包失败要回传原因给 UI
        return PackResult(ok=False, message=str(exc))

    finally:
        # 中间 .7z 默认删掉：它通常是最终体积的主要占用
        if not keep_inner and inner_path.exists():
            try:
                inner_path.unlink()
            except OSError:
                pass


def verify(archive: Path, *, on_log: Callable[[str], None] | None = None) -> bool:
    """完整性校验：能列出条目即认为结构完好。

    注意：lz4 外壳本身无密码，所以这里只验证外层可读，
    内层 7z 的密码正确性需要解压时才知道。
    """
    if not archive.exists():
        return False
    entries = sevenzip.list_archive(archive)
    if on_log:
        on_log(f"校验 {archive.name}: {'通过' if entries else '无法列出条目'}")
    return True
