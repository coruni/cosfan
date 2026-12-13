"""子进程调用：统一处理编码、超时、实时进度与取消。"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import threading
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path

IS_WINDOWS = os.name == "nt"


class ProcessError(RuntimeError):
    """外部程序以非零码退出。"""

    def __init__(self, message: str, returncode: int, stdout: str = "", stderr: str = "") -> None:
        super().__init__(message)
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class Cancelled(RuntimeError):
    """用户取消。"""


@dataclass
class CancelToken:
    """线程安全的取消信号。

    UI 线程置位，工作线程在每个输出行 / 阶段边界检查。
    """

    _event: threading.Event = field(default_factory=threading.Event)

    def cancel(self) -> None:
        self._event.set()

    def reset(self) -> None:
        self._event.clear()

    @property
    def cancelled(self) -> bool:
        return self._event.is_set()

    def raise_if_cancelled(self) -> None:
        if self._event.is_set():
            raise Cancelled("操作已取消")


#: 7z 输出里的百分比，用于解析进度
_PERCENT_RE = re.compile(r"(\d{1,3})%")


def _decode(raw: bytes) -> str:
    """7z/ffmpeg 在中文 Windows 上可能输出 GBK，Linux 上是 UTF-8。"""
    for encoding in ("utf-8", "gbk", "latin-1"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def run(
    cmd: Iterable[str | os.PathLike[str]],
    *,
    cwd: Path | str | None = None,
    timeout: float | None = None,
    cancel: CancelToken | None = None,
    on_output: Callable[[str], None] | None = None,
    on_progress: Callable[[int], None] | None = None,
    check: bool = True,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """执行命令并逐行回调输出。

    on_progress 会从输出里解析 `NN%`（7z 的格式），用于驱动进度条。
    取消通过终止进程实现——7z 解压/压缩本身没有优雅退出机制。
    """
    args = [str(part) for part in cmd]
    full_env = {**os.environ, **(env or {})}

    # Windows 下隐藏控制台窗口，否则 GUI 里会闪黑框
    creationflags = 0
    if IS_WINDOWS:
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    process = subprocess.Popen(
        args,
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        bufsize=0,
        env=full_env,
        creationflags=creationflags,
    )

    collected: list[str] = []
    last_percent = -1

    def reader() -> None:
        nonlocal last_percent
        assert process.stdout is not None
        buffer = b""
        while True:
            chunk = process.stdout.read(1)
            if not chunk:
                break
            # 7z 用 \r 刷新同一行进度，按 \r 和 \n 都切分
            if chunk in (b"\r", b"\n"):
                if buffer:
                    line = _decode(buffer)
                    buffer = b""
                    collected.append(line)
                    if on_output:
                        on_output(line)
                    if on_progress:
                        for match in _PERCENT_RE.finditer(line):
                            percent = int(match.group(1))
                            if percent != last_percent:
                                last_percent = percent
                                on_progress(percent)
                continue
            buffer += chunk
        if buffer:
            line = _decode(buffer)
            collected.append(line)
            if on_output:
                on_output(line)

    thread = threading.Thread(target=reader, name="process-reader", daemon=True)
    thread.start()

    try:
        while True:
            try:
                process.wait(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                if cancel is not None and cancel.cancelled:
                    process.kill()
                    process.wait()
                    thread.join(timeout=2)
                    raise Cancelled("操作已取消")
                if timeout is not None:
                    timeout -= 0.2
                    if timeout <= 0:
                        process.kill()
                        process.wait()
                        thread.join(timeout=2)
                        raise ProcessError(
                            f"命令执行超时: {' '.join(args[:3])}...", -1, "\n".join(collected)
                        )
    finally:
        thread.join(timeout=2)

    output = "\n".join(collected)
    result = subprocess.CompletedProcess(args, process.returncode, output, "")

    if check and process.returncode != 0:
        tail = "\n".join(collected[-15:])
        raise ProcessError(
            f"命令失败（退出码 {process.returncode}）: {Path(args[0]).name}\n{tail}",
            process.returncode,
            output,
        )
    return result


def human_size(num_bytes: float) -> str:
    """把字节数格式化成人读的大小。"""
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(num_bytes) < 1024 or unit == "TB":
            return f"{num_bytes:.1f} {unit}" if unit != "B" else f"{int(num_bytes)} B"
        num_bytes /= 1024
    return f"{num_bytes:.1f} TB"


def free_space(path: Path | str) -> int:
    """目标磁盘剩余空间（字节）。"""
    try:
        return shutil.disk_usage(str(path)).free
    except OSError:
        return 0


def python_executable() -> str:
    return sys.executable
