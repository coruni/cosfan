"""跨平台外部二进制发现。

优先级：
    1. 环境变量显式指定（SEVENZIP_PATH / FFMPEG_PATH / FFPROBE_PATH）
    2. 随包分发的 tool/bin/<name>/<platform>/
    3. 系统 PATH

目录布局（仓库里已有，注意 ffmpeg 目录名历史上拼成了 ffpmeg，两种都认）：
    tool/bin/7z/windows/7z.exe          tool/bin/7z/linux/7zz
    tool/bin/ffpmeg/windows/ffmpeg.exe  tool/bin/ffpmeg/linux/ffmpeg
"""

from __future__ import annotations

import os
import shutil
import stat
import sys
from dataclasses import dataclass
from pathlib import Path

IS_WINDOWS = os.name == "nt"
IS_LINUX = sys.platform.startswith("linux")
IS_MACOS = sys.platform == "darwin"

#: 平台目录名，与 tool/bin 下的子目录对应
PLATFORM_DIR = "windows" if IS_WINDOWS else "linux" if IS_LINUX else "macos"

#: tool/ 根目录（本文件位于 tool/app/core/ -> 上三级）
TOOL_ROOT = Path(__file__).resolve().parents[2]
BIN_ROOT = TOOL_ROOT / "bin"


class BinaryNotFound(RuntimeError):
    """找不到必需的外部程序。"""


@dataclass(frozen=True)
class Binary:
    """一个已定位的外部可执行文件。"""

    name: str
    path: Path

    def __str__(self) -> str:  # pragma: no cover - 仅用于日志
        return f"{self.name}@{self.path}"


def _candidates(subdir: str, *filenames: str) -> list[Path]:
    """按平台目录 + 可执行后缀展开候选路径。"""
    dirs = [BIN_ROOT / subdir / PLATFORM_DIR, BIN_ROOT / subdir]
    out: list[Path] = []
    for directory in dirs:
        for filename in filenames:
            out.append(directory / filename)
            if IS_WINDOWS:
                out.append(directory / f"{filename}.exe")
    return out


def _ensure_executable(path: Path) -> bool:
    """Linux/macOS 下从压缩包解出来的二进制常缺执行位，这里补上。"""
    if not path.is_file():
        return False
    if IS_WINDOWS:
        return True
    try:
        mode = path.stat().st_mode
        if not mode & stat.S_IXUSR:
            path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    except OSError:
        return False
    return os.access(path, os.X_OK)


def _resolve(name: str, env_key: str, subdirs: list[str], filenames: list[str]) -> Binary | None:
    """按「环境变量 → 随包目录 → PATH」的顺序解析。"""
    override = os.environ.get(env_key)
    if override:
        candidate = Path(override).expanduser()
        if _ensure_executable(candidate):
            return Binary(name, candidate)
        raise BinaryNotFound(f"{env_key} 指向的文件不可执行: {candidate}")

    for subdir in subdirs:
        for candidate in _candidates(subdir, *filenames):
            if _ensure_executable(candidate):
                return Binary(name, candidate)

    found = shutil.which(filenames[0])
    if found:
        return Binary(name, Path(found))
    return None


def find_7z() -> Binary | None:
    """7-Zip。

    Windows 用 7z.exe；Linux 优先 7zz（官方静态单文件，不依赖同目录 .so），
    其次 7z（需要随包的 7z.so 在同一目录）。
    """
    return _resolve(
        "7z",
        "SEVENZIP_PATH",
        ["7z"],
        ["7zz", "7z"] if not IS_WINDOWS else ["7z", "7za"],
    )


def find_ffmpeg() -> Binary | None:
    """ffmpeg。目录名历史上误拼为 ffpmeg，两种都认。"""
    return _resolve("ffmpeg", "FFMPEG_PATH", ["ffmpeg", "ffpmeg"], ["ffmpeg"])


def find_ffprobe() -> Binary | None:
    """ffprobe（与 ffmpeg 同目录）。"""
    return _resolve("ffprobe", "FFPROBE_PATH", ["ffmpeg", "ffpmeg"], ["ffprobe"])


def require_7z() -> Binary:
    binary = find_7z()
    if not binary:
        raise BinaryNotFound(
            "未找到 7-Zip。请把 7z 放到 tool/bin/7z/<platform>/ 下，"
            "或设置环境变量 SEVENZIP_PATH。"
        )
    return binary


def require_ffmpeg() -> Binary:
    binary = find_ffmpeg()
    if not binary:
        raise BinaryNotFound(
            "未找到 ffmpeg。请把 ffmpeg 放到 tool/bin/ffmpeg/<platform>/ 下，"
            "或设置环境变量 FFMPEG_PATH。"
        )
    return binary


@dataclass
class ToolchainStatus:
    """二进制自检结果，供界面展示与启动前校验。"""

    sevenzip: Binary | None
    ffmpeg: Binary | None
    ffprobe: Binary | None

    @property
    def ready(self) -> bool:
        """打包必需 7z；ffmpeg 只在视频相关处理时需要。"""
        return self.sevenzip is not None

    def summary(self) -> str:
        parts = [
            f"7z: {'✓ ' + str(self.sevenzip.path) if self.sevenzip else '✗ 未找到'}",
            f"ffmpeg: {'✓' if self.ffmpeg else '✗ 未找到'}",
        ]
        return " | ".join(parts)


def probe_toolchain() -> ToolchainStatus:
    return ToolchainStatus(sevenzip=find_7z(), ffmpeg=find_ffmpeg(), ffprobe=find_ffprobe())
