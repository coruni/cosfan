"""7-Zip 封装：解压、密码试错、压缩（zstd / lz4）。

只用命令行 7z，不依赖 py7zr —— 因为要支持 zstd 编解码，
那是 7-Zip ZS 分支独有的，Python 生态的 7z 库都不支持。
"""

from __future__ import annotations

import os
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

from ..core.binaries import require_7z
from ..core.process import CancelToken, ProcessError, run

#: 7z 判定「密码错误」的输出特征（多语言）
_WRONG_PASSWORD_MARKERS = (
    "wrong password",
    "data error in encrypted file",
    "cannot open encrypted archive",
    "密码错误",
    "指定的密码不正确",
    "encrypted file",
)

#: 7z 判定「需要密码」的特征
_NEEDS_PASSWORD_MARKERS = (
    "enter password",
    "cannot open encrypted archive. wrong password",
    "需要密码",
)


@dataclass
class ExtractResult:
    """解压结果。"""

    ok: bool
    output_dir: Path
    password_used: str | None = None
    file_count: int = 0
    message: str = ""
    #: 密码列表全部失败时为 True，界面可据此提示用户补充密码
    password_exhausted: bool = False


def _looks_like_wrong_password(output: str) -> bool:
    lowered = output.lower()
    return any(marker in lowered for marker in _WRONG_PASSWORD_MARKERS)


def list_archive(archive: Path, password: str | None = None, *, cancel: CancelToken | None = None) -> list[str]:
    """列出压缩包内条目路径。"""
    sevenzip = require_7z()
    cmd = [sevenzip.path, "l", "-slt", str(archive)]
    # 注意：不要传裸 `-p`。7z 见到不带值的 -p 会转去交互问密码，
    # 在 GUI（stdin 为 DEVNULL）下就是一次莫名其妙的失败。
    if password:
        cmd.append(f"-p{password}")

    result = run(cmd, cancel=cancel, check=False)
    if result.returncode != 0:
        return []

    entries: list[str] = []
    for line in result.stdout.splitlines():
        # -slt 输出里条目路径是 "Path = xxx"，头部也有一个 Path（压缩包自身）
        if line.startswith("Path = "):
            entries.append(line[len("Path = "):])
    # 第一条是压缩包自身的路径，去掉
    return entries[1:] if entries else []


def is_encrypted(archive: Path, *, cancel: CancelToken | None = None) -> bool:
    """判断压缩包是否需要密码。

    用 `7z t -p`（空密码）试跑：需要密码时会报错并提示输入。
    比解析 `7z l` 的 Encrypted 标记更可靠——那个标记只反映当前条目。
    """
    sevenzip = require_7z()
    result = run(
        [sevenzip.path, "t", str(archive)],
        cancel=cancel,
        check=False,
    )
    if result.returncode == 0:
        return False
    lowered = result.stdout.lower()
    return _looks_like_wrong_password(result.stdout) or "password" in lowered


def _failure_reason(output: str) -> str:
    """从 7z 输出里挑一行真正有用的错误，而不是 "Compressed: 0" 这种统计行。"""
    keywords = ("error", "wrong password", "cannot", "can not", "错误", "失败", "密码")
    for line in reversed(output.splitlines()):
        text = line.strip()
        if not text or text.startswith(("Path =", "Size:", "Files:", "Folders:", "Compressed:")):
            continue
        if any(word in text.lower() for word in keywords):
            return text
    return ""


def extract(
    archive: Path,
    output_dir: Path,
    passwords: Iterable[str] = (),
    *,
    cancel: CancelToken | None = None,
    on_progress: Callable[[int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> ExtractResult:
    """解压压缩包，按顺序试密码。

    策略：
    1. 先用空密码试 —— 大量资源其实没设密码，能省掉一轮试错。
    2. 依次试密码列表，命中即停。
    3. 全部失败时把错误抛给上层，由 UI 提示用户补充密码。

    「空密码」这一轮**不带 `-p`**：7z 只有检测到确实需要密码时才会去问，
    stdin 已经接到 DEVNULL，所以加密包会直接报错退出而不会卡住；
    不带值的裸 `-p` 反而会强制触发交互提问。
    """
    sevenzip = require_7z()
    output_dir.mkdir(parents=True, exist_ok=True)

    candidates: list[str] = [""]
    seen: set[str] = set()
    for password in passwords:
        if password and password not in seen:
            seen.add(password)
            candidates.append(password)

    last_output = ""
    for index, password in enumerate(candidates):
        if cancel is not None:
            cancel.raise_if_cancelled()

        cmd = [
            sevenzip.path,
            "x",
            str(archive),
            f"-o{output_dir}",
            "-y",
            # -aos 跳过已存在，避免重复解压时卡在交互提问
            "-aos",
            # 输出用 UTF-8，跨平台文件名不乱码
            "-sccUTF-8",
        ]
        if password:
            cmd.append(f"-p{password}")

        if on_log:
            label = "空密码" if not password else f"密码 {password}"
            on_log(f"尝试解压（{label}）: {archive.name}")

        result = run(cmd, cancel=cancel, check=False, on_progress=on_progress)
        last_output = result.stdout

        if result.returncode == 0:
            file_count = sum(1 for _ in output_dir.rglob("*") if _.is_file())
            return ExtractResult(
                ok=True,
                output_dir=output_dir,
                password_used=password,
                file_count=file_count,
            )

        # 非密码原因的错误（磁盘满、文件损坏）直接放弃，继续试密码没意义
        if not _looks_like_wrong_password(result.stdout) and index == 0:
            # 首次失败但不是密码问题，仍可能因为「有密码」被误判，继续试一轮
            continue

    file_count = sum(1 for _ in output_dir.rglob("*") if _.is_file())
    reason = _failure_reason(last_output)
    return ExtractResult(
        ok=False,
        output_dir=output_dir,
        file_count=file_count,
        message=reason or "密码均不正确或压缩包已损坏",
        password_exhausted=True,
    )


def compress_zstd(
    source: Path,
    output: Path,
    *,
    password: str = "",
    encrypt_header: bool = True,
    level: int = 12,
    cancel: CancelToken | None = None,
    on_progress: Callable[[int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> Path:
    """用 7z + zstd 打包。

    -m0=zstd        指定主压缩算法为 zstd（7-Zip ZS 分支支持）
    -mx=<level>     压缩等级
    -p<pwd>         加密口令（为空则完全不加 -p，见下方说明）
    -mhe=on         加密文件名（连目录结构都看不到）
    """
    sevenzip = require_7z()
    output.parent.mkdir(parents=True, exist_ok=True)

    cmd = [
        sevenzip.path,
        "a",
        "-t7z",
        "-m0=zstd",
        f"-mx={max(0, min(level, 22))}",
        "-sccUTF-8",
        "-y",
    ]
    # 只有真的给了密码才带 -p：裸 `-p` 会让 7z 转去交互问密码，
    # 而 GUI 下 stdin 是 DEVNULL，表现为退出码 255 / Break signaled。
    if password:
        cmd.append(f"-p{password}")
        if encrypt_header:
            cmd.append("-mhe=on")

    cmd.extend([str(output), source.name])

    if on_log:
        on_log(f"7z+zstd 打包: {output.name}")

    # 在 source 的父目录执行，这样压缩包内顶层就是 source 目录名
    run(cmd, cwd=source.parent, cancel=cancel, on_progress=on_progress)

    if not output.exists():
        raise ProcessError(f"打包未生成文件: {output}", -1)
    return output


def compress_lz4(
    source: Path,
    output: Path,
    *,
    level: int = 12,
    cancel: CancelToken | None = None,
    on_progress: Callable[[int], None] | None = None,
    on_log: Callable[[str], None] | None = None,
) -> Path:
    """用 7z 的 lz4 编解码器生成标准 LZ4 帧文件。

    产物是标准 `.lz4`（帧魔数 04 22 4D 18），可用 lz4 命令行解压。
    注意 lz4 是纯压缩算法，本身不支持密码，所以密码只能加在里层 7z 上。
    """
    sevenzip = require_7z()
    output.parent.mkdir(parents=True, exist_ok=True)

    cmd = [
        sevenzip.path,
        "a",
        "-tlz4",
        f"-mx={max(0, min(level, 12))}",
        "-y",
        str(output),
        source.name,
    ]

    if on_log:
        on_log(f"lz4 二次封装: {output.name}")

    run(cmd, cwd=source.parent, cancel=cancel, on_progress=on_progress)

    if not output.exists():
        raise ProcessError(f"lz4 封装未生成文件: {output}", -1)
    return output


def version() -> str:
    """取 7z 版本号，用于界面自检展示。"""
    sevenzip = require_7z()
    result = run([sevenzip.path], check=False)
    match = re.search(r"7-Zip\s+([\d.]+)", result.stdout)
    return match.group(1) if match else "unknown"
