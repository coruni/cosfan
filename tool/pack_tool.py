# -*- coding: utf-8 -*-
"""
图包打包小工具
==============

输入: 文件夹 / 压缩包及分卷 / 散文件，支持多选和拖放
每个条目各自独立走完整流程:
  1. 文件夹 -> 直接用; 压缩包 -> 用 7z 解压到临时目录; 散文件 -> 收进临时目录
  2. 对文件做「自然排序」(img2 排在 img10 前)
  3. 原地重命名为 001, 002, 003 ... (保留扩展名)
  4. 用 ffmpeg 只清除图片的「备注/注释」类元数据 (comment / description)
     —— 保留拍摄参数等其它 exif
  5. 打包两层: 内层 7z(可选密码, -mhe=on) -> 外层 7z + LZ4 -> 最终 .7z.lz4
  6. 成功后删除该条目的原件 (文件夹/压缩包/散文件都删); 失败则保留原件并回滚重命名

产物: 每个条目一个 .7z.lz4, 放在该条目原位置的同一层目录。
依赖:
  - 7z: 优先项目自带的 7-Zip-Zstandard(Windows: 7z.exe; Linux: bin/7z/linux/7zz),
        也支持手动指定; 必须带 LZ4 编码器(外层打包用 -m0=lz4), 系统自带 p7zip/7zz 一般没有
  - ffmpeg: 自动探测 PATH / 项目 tool/bin / 常见安装位置, 也支持手动指定;
            找不到则跳过去备注, 其余照常。
"""

import os
import re
import json
import math
import queue
import sqlite3
import shutil
import tempfile
import subprocess
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

import tkinter as tk
from tkinter import ttk, filedialog, messagebox, simpledialog
if __package__:
    from .baidu_upload import BaiduDrive, FILE_PARALLEL, MAX_TIMEOUT, MIN_TIMEOUT
    from .delivery_cleanup import cleanup_after_delivery, web_dir_for_output
    from .site_publish import Delivery, ReviewSite
    from .processing_history import PendingUpload, history, packable, pending_outputs, run_once, uploaded
    from .archive_volumes import discover_volumes, input_key, volume_member
else:
    from baidu_upload import BaiduDrive, FILE_PARALLEL, MAX_TIMEOUT, MIN_TIMEOUT
    from delivery_cleanup import cleanup_after_delivery, web_dir_for_output
    from site_publish import Delivery, ReviewSite
    from processing_history import PendingUpload, history, packable, pending_outputs, run_once, uploaded
    from archive_volumes import discover_volumes, input_key, volume_member

try:
    if __package__:
        from . import tg_download as tg
    else:
        import tg_download as tg
except Exception:  # noqa: BLE001
    tg = None

APP_TITLE = "图包打包工具"
HEAVY_STAGE_LOCK = threading.Lock()


def config_path():
    """Per-user settings file; keep credentials and preferences out of the repo."""
    if os.name == "nt":
        base = Path(os.environ.get("APPDATA") or (Path.home() / "AppData" / "Roaming"))
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or (Path.home() / ".config"))
    return base / "Cosfan" / "pack_tool.json"


_UPLOAD_PERCENT = re.compile(r"(\d+(?:\.\d+)?)%\s*$")


def upload_percent(message):
    match = _UPLOAD_PERCENT.search(message)
    return min(100.0, float(match.group(1))) if match else None


def _fmt_size(n):
    """字节数转人类可读体积, 用于下载进度显示。"""
    try:
        n = float(n)
    except (TypeError, ValueError):
        return "?"
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f}{unit}" if unit == "B" else f"{n:.1f}{unit}"
        n /= 1024

ROOT = Path(__file__).resolve().parent.parent
TOOL_DIR = Path(__file__).resolve().parent

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".bmp",
    ".tif", ".tiff", ".heic", ".heif", ".avif",
}
# 7z 常见可解压扩展名
ARCHIVE_EXTS = {
    ".7z", ".zip", ".rar", ".tar", ".gz", ".bz2", ".xz", ".zst",
    ".tgz", ".tbz2", ".txz", ".iso", ".cab", ".arj", ".lzh",
}
EXCLUDE_NAMES = {"desktop.ini", "thumbs.db"}


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def natural_key(name):
    """自然排序: 把数字当数值比较, img2 < img10。"""
    return [int(t) if t.isdigit() else t.lower()
            for t in re.split(r"(\d+)", name)]


def is_archive(path):
    """按扩展名判断是否为可解压压缩包。"""
    name = path.name.lower()
    # .tar.gz 之类复合后缀: 去掉最后一个后缀后还命中也算
    if volume_member(name) or name.endswith(tuple(ARCHIVE_EXTS)):
        return True
    stem = name
    while "." in stem:
        stem = stem.rsplit(".", 1)[0]
        if stem.endswith(tuple(ARCHIVE_EXTS)):
            return True
    return False


def _ensure_executable(path):
    """POSIX 下给随包二进制补上可执行位(拷贝/解压可能丢权限)。"""
    if os.name == "nt":
        return
    try:
        mode = path.stat().st_mode
        if not mode & 0o111:
            path.chmod(mode | 0o755)
    except OSError:
        pass


def find_sevenzip():
    """查找 7-Zip-Zstandard 可执行文件: 优先随包版本(按平台), 再查 PATH。"""
    if os.name == "nt":
        names = ("7z.exe", "7za.exe")
        dirs = [
            TOOL_DIR / "bin" / "7z" / "windows" / "7-Zip-Zstandard",
            TOOL_DIR / "bin" / "7z" / "7-Zip-Zstandard",
            ROOT / "tool" / "bin" / "7z" / "windows" / "7-Zip-Zstandard",
        ]
    else:
        # Linux/macOS: 随包的 7zz 是单文件含全部编码器(LZ4/ZSTD 等)的版本;
        # 7z + 7z.so 组合也兼容(优先级略低)。
        names = ("7zz", "7z", "7za")
        dirs = [
            TOOL_DIR / "bin" / "7z" / "linux",
            TOOL_DIR / "bin" / "7z" / "linux" / "7-Zip-Zstandard",
            TOOL_DIR / "bin" / "7z",
        ]
    for d in dirs:
        for name in names:
            p = d / name
            if p.is_file():
                _ensure_executable(p)
                return str(p)
    which_names = ("7z", "7za", "7zz") if os.name == "nt" else ("7zz", "7z", "7za", "7zr")
    for name in which_names:
        found = shutil.which(name)
        if found:
            return found
    return ""


def sevenzip_codecs(sevenzip):
    """解析 `<7z> i` 的 Codecs 段, 返回支持的编码器名集合(大写)。失败返回空集合。"""
    if not sevenzip:
        return set()
    try:
        proc = subprocess.run(
            [sevenzip, "i"], capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=15,
        )
    except Exception:  # noqa: BLE001
        return set()
    txt = (proc.stdout or "") + "\n" + (proc.stderr or "")
    m = re.search(r"^Codecs:\s*$\n(.*?)(?:^\S[^\n]*:\s*$|\Z)", txt, re.M | re.S)
    section = m.group(1) if m else txt
    names = set()
    for line in section.splitlines():
        parts = line.split()
        if parts:
            names.add(parts[-1].upper())
    return names


def sevenzip_has_lz4(sevenzip):
    """外层打包用 -m0=lz4; 系统自带的 p7zip / 官方 7zz 通常不含该编码器。"""
    return "LZ4" in sevenzip_codecs(sevenzip)


def find_ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found
    candidates = [
        TOOL_DIR / "bin" / "ffmpeg" / "windows" / "bin" / "ffmpeg.exe",
        TOOL_DIR / "bin" / "ffmpeg" / "bin" / "ffmpeg.exe",
        TOOL_DIR / "bin" / "ffmpeg" / "ffmpeg.exe",
        TOOL_DIR / "ffmpeg.exe",
    ]
    for p in candidates:
        if p.is_file():
            return str(p)
    for base in (os.environ.get("ProgramFiles", ""),
                 os.environ.get("ProgramFiles(x86)", ""),
                 os.environ.get("LOCALAPPDATA", "")):
        if not base:
            continue
        for rel in (r"ffmpeg\bin\ffmpeg.exe", r"ffmpeg\ffmpeg.exe"):
            p = Path(base) / rel
            if p.is_file():
                return str(p)
    return ""


def list_target_files(folder):
    """列出要处理的顶层文件 (排除隐藏文件 / 临时文件 / 系统文件)。"""
    result = []
    for p in folder.iterdir():
        if not p.is_file():
            continue
        if p.name.startswith(".") or p.name.startswith("__pack_tmp__"):
            continue
        if p.name.lower() in EXCLUDE_NAMES or p.name.lower().endswith(".7z.lz4"):
            continue
        result.append(p)
    return sorted(result, key=lambda p: natural_key(p.name))


# ---------------------------------------------------------------------------
# Windows 文件拖拽 (纯 ctypes, 无第三方依赖)
# ---------------------------------------------------------------------------

def enable_file_drop(root, on_paths):
    """
    让 tkinter 窗口接受文件拖放。成功返回 True。
    仅 Windows 有效; 失败静默返回 False, 不影响按钮选择方式。
    """
    if os.name != "nt":
        return False
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        shell32 = ctypes.windll.shell32

        WM_DROPFILES = 0x0233
        GWL_WNDPROC = -4
        hwnd = int(root.frame(), 16)
        if not hwnd:
            hwnd = int(root.winfo_id(), 16)

        GetWindowLong = user32.GetWindowLongPtrW if hasattr(user32, "GetWindowLongPtrW") else user32.GetWindowLongW
        SetWindowLong = user32.SetWindowLongPtrW if hasattr(user32, "SetWindowLongPtrW") else user32.SetWindowLongW
        GetWindowLong.argtypes = [wintypes.HWND, ctypes.c_int]
        GetWindowLong.restype = ctypes.c_ssize_t
        SetWindowLong.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
        SetWindowLong.restype = ctypes.c_ssize_t
        user32.CallWindowProcW.argtypes = [ctypes.c_ssize_t, wintypes.HWND,
                                           wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.CallWindowProcW.restype = ctypes.c_ssize_t
        shell32.DragQueryFileW.argtypes = [wintypes.HANDLE, wintypes.UINT,
                                           wintypes.LPWSTR, wintypes.UINT]
        shell32.DragQueryFileW.restype = wintypes.UINT
        shell32.DragFinish.argtypes = [wintypes.HANDLE]
        shell32.DragAcceptFiles.argtypes = [wintypes.HWND, wintypes.BOOL]

        old_proc = GetWindowLong(hwnd, GWL_WNDPROC)
        if not old_proc:
            return False

        WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND,
                                     wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

        def _proc(h, msg, wp, lp):
            try:
                if msg == WM_DROPFILES:
                    hdrop = wintypes.HANDLE(wp)
                    count = shell32.DragQueryFileW(hdrop, 0xFFFFFFFF, None, 0)
                    paths = []
                    for i in range(count):
                        size = shell32.DragQueryFileW(hdrop, i, None, 0)
                        buf = ctypes.create_unicode_buffer(size + 1)
                        shell32.DragQueryFileW(hdrop, i, buf, size + 1)
                        paths.append(buf.value)
                    shell32.DragFinish(hdrop)
                    if paths:
                        # 回调运行在 GUI 线程的消息循环里, 这里只做纯 Python
                        # 投递, 不要在 ctypes 回调里调用任何 tkinter 方法
                        on_paths(paths)
                    return 0
            except Exception:  # noqa: BLE001
                pass
            return user32.CallWindowProcW(old_proc, h, msg, wp, lp)

        new_proc = WNDPROC(_proc)
        # 关键: 保持引用, 防止被 GC 导致回调失效/崩溃
        root._packtool_drop_proc = new_proc
        SetWindowLong(hwnd, GWL_WNDPROC, ctypes.cast(new_proc, ctypes.c_void_p).value)
        shell32.DragAcceptFiles(hwnd, True)
        return True
    except Exception:  # noqa: BLE001
        return False


# ---------------------------------------------------------------------------
# 核心步骤
# ---------------------------------------------------------------------------

def rename_files(folder, files, log):
    """两阶段原地重命名, 避免目标名已存在时冲突。返回映射供回滚。"""
    width = max(3, len(str(len(files))))
    mapping = []
    tmp_list = []
    for i, src in enumerate(files, 1):
        tmp = folder / f"__pack_tmp__{i:06d}{src.suffix}"
        src.rename(tmp)
        tmp_list.append((tmp, src.suffix, src))
    for i, (tmp, suffix, original) in enumerate(tmp_list, 1):
        target = folder / f"{i:0{width}d}{suffix}"
        tmp.rename(target)
        mapping.append((original, target))
        log(f"重命名: {original.name}  ->  {target.name}")
    return mapping


def rollback_rename(mapping, log):
    for original, target in reversed(mapping):
        try:
            if target.exists():
                stage = target.with_name("__pack_rollback__" + target.name)
                target.rename(stage)
                stage.rename(original)
        except Exception as exc:  # noqa: BLE001
            log(f"[警告] 回滚 {target.name} 失败: {exc}")
    log("已回滚文件名。")


def strip_image_comments(files, ffmpeg, log):
    """只清除图片备注/注释字段, 保留其它 exif。无 ffmpeg 则跳过。"""
    if not ffmpeg:
        log("[跳过] 未找到 ffmpeg, 不处理图片备注。")
        return 0, 0
    images = [p for p in files if p.suffix.lower() in IMAGE_EXTS]
    if not images:
        log("[跳过] 没有图片文件, 无需去备注。")
        return 0, 0
    done = failed = 0
    for p in images:
        tmp = p.with_name("__pack_tmp_meta__" + p.name)
        cmd = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-i", str(p), "-map", "0", "-c", "copy", "-map_metadata", "0",
            "-metadata", "comment=", "-metadata", "description=",
            "-metadata", "ImageDescription=", str(tmp),
        ]
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=120,
            )
            if proc.returncode == 0 and tmp.exists() and tmp.stat().st_size > 0:
                os.replace(tmp, p)
                done += 1
            else:
                if tmp.exists():
                    tmp.unlink()
                failed += 1
                log(f"[警告] 去备注失败: {p.name} - {(proc.stderr or '').strip()[:160]}")
        except Exception as exc:  # noqa: BLE001
            if tmp.exists():
                tmp.unlink()
            failed += 1
            log(f"[警告] 去备注异常: {p.name} - {exc}")
    log(f"去备注完成: 成功 {done} 张, 失败 {failed} 张。")
    return done, failed


def web_dir_for(entry, volumes=None):
    """条目同级的 web 目录: 文件夹用『名字_web』, 文件用『文件名(去扩展名)_web』。"""
    entry = Path(entry)
    base = volumes.name if volumes else (entry.name if entry.is_dir() else entry.stem)
    return entry.parent / f"{base}_web"


AVIF_SPEED_FAST = 10      # 最快: 画质几乎无损, 体积略大
AVIF_SPEED_BALANCED = 8   # 均衡
AVIF_SPEED_QUALITY = None # 原画质最优(最慢, 体积最小)


def make_web_avif(files, web_dir, quality, ffmpeg, log, speed=None, workers=4,
                  max_edge=0):
    """
    把图片转成 avif 存到 web_dir, 文件名沿用原序号(001.jpg -> 001.avif)。
    只转图片; 优先 Pillow(speed 参数 + 多线程加速), 无 Pillow 时降级 ffmpeg libaom。
    max_edge>0 时按长边等比缩放(只缩小不放大), 用于网页瘦身。
    失败不中断主流程, 只记警告。
    """

    images = [p for p in files if p.suffix.lower() in IMAGE_EXTS]
    if not images:
        log("[avif] 没有图片, 跳过 web 副本。")
        return None

    web_dir = Path(web_dir)
    web_dir.mkdir(parents=True, exist_ok=True)
    # 清掉旧 avif, 避免上次残留(只删本工具产物 *.avif)
    for old in web_dir.glob("*.avif"):
        try:
            old.unlink()
        except Exception:  # noqa: BLE001
            pass

    try:
        from PIL import Image as PILImage
    except Exception:  # noqa: BLE001
        PILImage = None

    def convert_one(src):
        dst = web_dir / f"{src.stem}.avif"
        ok = False
        if PILImage is not None:
            try:
                with PILImage.open(src) as im:
                    if im.mode not in ("RGB", "RGBA"):
                        im = im.convert("RGB")
                    if max_edge and max(im.size) > max_edge:
                        ratio = max_edge / max(im.size)
                        new_size = (max(1, round(im.width * ratio)),
                                    max(1, round(im.height * ratio)))
                        im = im.resize(new_size, PILImage.LANCZOS)
                    kw = {"quality": quality}
                    if speed is not None:
                        kw["speed"] = speed
                    im.save(dst, "AVIF", **kw)
                ok = dst.exists() and dst.stat().st_size > 0
            except Exception as exc:  # noqa: BLE001
                log(f"[avif] Pillow 失败 {src.name}: {str(exc)[:120]}")
        if not ok and ffmpeg:
            try:
                crf = max(10, min(50, int(round(63 - quality * 0.5))))
                cmd = [
                    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-i", str(src),
                ]
                if max_edge:
                    cmd += ["-vf", f"scale='if(gt(iw,ih),{max_edge},-1)':"
                                     f"'if(gt(iw,ih),-1,{max_edge})'"]
                cmd += ["-c:v", "libaom-av1", "-crf", str(crf),
                        "-cpu-used", "8", "-row-mt", "1", "-frames:v", "1", str(dst)]
                proc = subprocess.run(cmd, capture_output=True, text=True,
                                      encoding="utf-8", errors="replace", timeout=180)
                ok = proc.returncode == 0 and dst.exists() and dst.stat().st_size > 0
            except Exception as exc:  # noqa: BLE001
                log(f"[avif] ffmpeg 失败 {src.name}: {str(exc)[:120]}")
        return ok

    n_workers = max(1, min(workers, len(images)))
    if n_workers > 1:
        results = list(ThreadPoolExecutor(max_workers=n_workers).map(convert_one, images))
    else:
        results = [convert_one(src) for src in images]

    done = sum(1 for ok in results if ok)
    fail = len(results) - done
    if fail:
        for src, ok in zip(images, results):
            if not ok:
                log(f"[警告] avif 转换失败: {src.name}")
    speed_label = {10: "快", 8: "均衡", None: "原画质"}.get(speed, str(speed))
    edge_label = f"长边<={max_edge}" if max_edge else "原尺寸"
    log(f"[avif] web 副本完成: 成功 {done} 张, 失败 {fail} 张, 速度={speed_label}, "
        f"{edge_label}, 并发={n_workers} -> {web_dir}")
    return [web_dir / f"{src.stem}.avif" for src, ok in zip(images, results) if ok]


def iter_image_dirs(root):
    """递归产出所有『直接含图片文件』的目录(含 root 自身), 保持目录树结构。"""
    result = []
    for dirpath, dirnames, filenames in os.walk(root):
        # 排除隐藏目录 / 本工具临时目录
        dirnames[:] = [d for d in dirnames
                       if not d.startswith(".") and not d.startswith("__pack_tmp__")]
        if any(Path(f).suffix.lower() in IMAGE_EXTS for f in filenames):
            result.append(Path(dirpath))
    # 让父目录排在子目录前, 同层按自然序, 日志可读
    result.sort(key=lambda p: (len(p.relative_to(root).parts), natural_key(str(p))))
    return result


def pack_two_layers(folder, password, sevenzip, out_path, log):
    """内层 7z(可选密码) -> 外层 7z+LZ4 -> 只留 .7z.lz4"""
    with tempfile.TemporaryDirectory(prefix="packtool_") as td:
        inner = Path(td) / "inner.7z"
        outer_tmp = Path(td) / "outer.7z.lz4"

        cmd_inner = [sevenzip, "a", "-t7z", str(inner), "-ssc-", "-xr!.tg-*.part", "-xr!*.7z.lz4", "."]
        if password:
            cmd_inner += ["-p" + password, "-mhe=on"]
        log("打包内层 7z" + (" (已加密)" if password else "") + " ...")
        proc = subprocess.run(cmd_inner, cwd=str(folder), capture_output=True,
                              text=True, encoding="utf-8", errors="replace")
        if proc.returncode != 0 or not inner.exists():
            raise RuntimeError("内层 7z 失败: " + (proc.stdout or proc.stderr or "")[-500:])
        log(f"内层完成: {inner.stat().st_size / 1024 / 1024:.2f} MB")

        cmd_outer = [sevenzip, "a", "-t7z", "-m0=lz4", "-mx=9",
                     str(outer_tmp), str(inner)]
        log("打包外层 LZ4 ...")
        proc = subprocess.run(cmd_outer, capture_output=True, text=True,
                              encoding="utf-8", errors="replace")
        if proc.returncode != 0 or not outer_tmp.exists():
            raise RuntimeError("外层 LZ4 失败: " + (proc.stdout or proc.stderr or "")[-500:])

        out_path.parent.mkdir(parents=True, exist_ok=True)
        if out_path.exists():
            out_path.unlink()
        shutil.move(str(outer_tmp), str(out_path))
        log(f"产物: {out_path}")
        log(f"大小: {out_path.stat().st_size / 1024 / 1024:.2f} MB")
    return out_path


def prepare_workspace(entry, sevenzip, unzip_pwd, log, volumes=None):
    """
    把一个条目准备好, 返回 (待处理目录, 产物路径, 临时目录对象或None, 条目类型)。
    调用方负责在 finally 里清理临时目录对象。
    """
    entry = Path(entry)
    if entry.is_dir():
        log(f"[文件夹] {entry.name}")
        out = entry.parent / f"{entry.name}.7z.lz4"
        return entry, out, None, "dir"

    if is_archive(entry):
        volumes = volumes or discover_volumes(entry)
        source = volumes.first if volumes else entry
        base = volumes.name if volumes else entry.stem
        tmp = tempfile.TemporaryDirectory(prefix="packtool_unzip_")
        dest = Path(tmp.name)
        label = f"编号压缩包 · {len(volumes.files)} 个" if volumes and volumes.independent else (
            f"分卷 · {len(volumes.files)} 卷" if volumes else "压缩包"
        )
        log(f"[{label}] {source.name} -> 解压到临时目录 ...")
        archives = volumes.files if volumes and volumes.independent else (source,)
        try:
            for index, archive in enumerate(archives, 1):
                if len(archives) > 1:
                    log(f"解压第 {index}/{len(archives)} 个: {archive.name}")
                cmd = [sevenzip, "x", str(archive), "-o" + str(dest), "-y", "-bso0", "-bsp0"]
                if len(archives) > 1:
                    cmd.append("-aou")  # 不覆盖前一个包里的同名视频
                if unzip_pwd:
                    cmd.append("-p" + unzip_pwd)
                with HEAVY_STAGE_LOCK:
                    proc = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                                          encoding="utf-8", errors="replace")
                if proc.returncode != 0:
                    detail = "\n".join(part for part in (proc.stderr, proc.stdout) if part)
                    raise RuntimeError(
                        f"解压失败（{archive.name}），请检查分卷是否齐全、密码是否正确及文件是否损坏。\n"
                        + detail[-700:]
                    )
        except Exception:
            tmp.cleanup()
            raise
        # 保持原目录结构: 整个解压目录作为工作区, 递归处理其中每个子目录
        log("解压完成, 保持原目录结构。")
        out = entry.parent / f"{base}.7z.lz4"
        return dest, out, tmp, "archive"

    if entry.is_file():
        tmp = tempfile.TemporaryDirectory(prefix="packtool_file_")
        dest = Path(tmp.name)
        log(f"[散文件] {entry.name}")
        with HEAVY_STAGE_LOCK:
            shutil.copy2(entry, dest / entry.name)
        out = entry.parent / f"{entry.stem}.7z.lz4"
        return dest, out, tmp, "file"

    raise RuntimeError(f"无效条目: {entry}")


def process_one(entry, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                delete_original, log, do_avif=False, avif_quality=80,
                avif_speed=None, avif_max_edge=0, drive=None, upload_progress=None):
    volumes = discover_volumes(entry)
    paths = volumes.files if volumes else (Path(entry),)
    return run_once(config_path().parent, paths, lambda: _process_one(
        entry, password, unzip_pwd, ffmpeg, sevenzip, do_strip, delete_original, log,
        do_avif, avif_quality, avif_speed, avif_max_edge, drive, upload_progress, volumes
    ), log, HEAVY_STAGE_LOCK, do_strip)


def _process_one(entry, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                 delete_original, log, do_avif, avif_quality, avif_speed, avif_max_edge,
                 drive, upload_progress, volumes):
    """
    处理单个条目, 返回产物路径。失败时抛异常, 不删原件。

    保持原目录结构: 递归进入每个含图片的目录, 只处理图片(自然排序+001重命名+
    去备注+avif副本); 视频等非图片不重命名、不转码, 原样留在目录里随包一起打包。
    avif 副本按相对目录结构镜像到『名字_web/』下。
    """
    web_dir = web_dir_for(entry, volumes) if do_avif else None
    previews = []
    work, out, tmp, _ = prepare_workspace(entry, sevenzip, unzip_pwd, log, volumes)
    all_mapping = []
    try:
        dirs = iter_image_dirs(work)
        if not dirs:
            if not any(packable(path) for path in work.rglob("*")):
                raise RuntimeError("过滤临时文件后没有可打包的文件。")
            log("没有图片，按原样将视频和其他文件打包。")

        total_img = 0
        for folder in dirs:
            rel = folder.relative_to(work)
            label = str(rel) if str(rel) != "." else "(根目录)"
            images = sorted(
                [p for p in folder.iterdir()
                 if p.is_file() and p.suffix.lower() in IMAGE_EXTS
                 and not p.name.startswith(".") and not p.name.startswith("__pack_tmp__")],
                key=lambda p: natural_key(p.name),
            )
            if not images:
                continue
            total_img += len(images)
            log(f"[{label}] {len(images)} 张图片, 已自然排序。")

            # 每个目录独立从 001 开始编号; 两阶段重命名避免撞名
            width = max(3, len(str(len(images))))
            triples = []  # (原始路径, 临时路径, 目标路径)
            for i, src in enumerate(images, 1):
                target = folder / f"{i:0{width}d}{src.suffix}"
                if target == src:
                    triples.append((src, src, src))
                    continue
                stage = folder / f"__pack_tmp__{i:06d}{src.suffix}"
                src.rename(stage)
                triples.append((src, stage, target))
            for original, stage, target in triples:
                if stage != target:
                    stage.rename(target)
                    if original != target:
                        all_mapping.append((original, target))
                        log(f"重命名: {original.name}  ->  {target.name}")

            renamed = [t for _, _, t in triples]
            if do_strip:
                with HEAVY_STAGE_LOCK:
                    strip_image_comments(renamed, ffmpeg, log)
            if do_avif:
                sub_web = web_dir / rel if str(rel) != "." else web_dir
                with HEAVY_STAGE_LOCK:
                    converted = make_web_avif(renamed, sub_web, avif_quality, ffmpeg, log,
                                              speed=avif_speed, max_edge=avif_max_edge)
                previews.extend(image.resolve() for image in converted or [])

        log(f"图片合计 {total_img} 张, 分布于 {len(dirs)} 个目录。")

        if do_strip is False:
            log("[跳过] 未勾选去备注。")
        if do_avif is False:
            log("[跳过] 未勾选生成 web avif 副本。")

        with HEAVY_STAGE_LOCK:
            if drive and out.exists():
                base = out.name.removesuffix(".7z.lz4")
                index = 1
                while out.exists():
                    out = out.with_name(f"{base} ({index}).7z.lz4")
                    index += 1
            pack_two_layers(work, password, sevenzip, out, log)
    except Exception:
        if all_mapping:
            log("[错误] 流程中断, 回滚文件名 ...")
            rollback_rename(all_mapping, log)
        raise
    finally:
        if tmp is not None:
            tmp.cleanup()

    if drive:
        try:
            title = volumes.name if volumes else (Path(entry).name if Path(entry).is_dir() else Path(entry).stem)
            result = drive.send(out, title, previews, upload_progress)
        except Exception as exc:
            detail = f"上传或投稿失败，保留原件和成品 {out}。请在队列中重试失败步骤。{exc}"
            upload_progress(detail)
            raise PendingUpload(detail, out) from exc
        log(result)
        upload_progress(result)
        cleanup_after_delivery(out, web_dir, delivered=bool(getattr(drive, "site", None)), log=log)

    if delete_original:
        for target in volumes.files if volumes else (Path(entry),):
            try:
                if target.is_dir():
                    if any(not packable(p) for p in target.rglob("*") if p.is_file()):
                        log(f"目录含未打包文件，保留原目录 {target}")
                        continue
                    shutil.rmtree(target)
                else:
                    target.unlink()
                log(f"已删除原件: {target}")
            except OSError as exc:
                log(f"[警告] 原件删除失败: {target} - {exc}")
    return out


# ---------------------------------------------------------------------------
# GUI
# ---------------------------------------------------------------------------

class PackQueue:
    """One consumer, with a reorderable waiting list shared with the UI."""
    def __init__(self, entries, streaming=False):
        self.condition = threading.Condition()
        self.waiting = OrderedDict()
        self.streaming = streaming
        self.current = None
        self.finished = False
        self.total = 0
        self.attempted = set()
        for entry in entries:
            self.put(entry)

    def put(self, entry):
        with self.condition:
            if entry is None:
                self.streaming = False
            else:
                key = input_key(entry)
                if self.finished or key == self.current or key in self.waiting:
                    return False
                self.waiting[key] = str(entry)
                self.total += 1
            self.condition.notify()
            return True

    def prioritize(self, entry, *, check_only=False):
        key = input_key(entry)
        with self.condition:
            if key not in self.waiting:
                return False
            if not check_only:
                self.waiting.move_to_end(key, last=False)
            return True

    def get(self):
        with self.condition:
            self.current = None
            self.condition.wait_for(lambda: self.waiting or not self.streaming)
            if not self.waiting:
                self.finished = True
                return None
            self.current, entry = self.waiting.popitem(last=False)
            self.attempted.add(self.current)
            return entry


class App:
    def __init__(self, root):
        self.root = root
        root.title(APP_TITLE)
        root.geometry("980x740")
        root.minsize(820, 620)

        self.q = queue.Queue()
        self.code_answer = queue.Queue()  # 验证码/密码回调: 线程等待, 主线程填入
        self.tg_busy = False
        self.tg_wait_until = 0
        self.pack_queue = None
        self.tg_stream_active = False
        self.tg_monitor_stop = None
        self.tg_monitoring = False
        self.tg_control = None
        self.tg_active_client = None
        self.tg_paused = False
        self.running = False
        self.entries = []
        self.tg_entries = set()
        self.transfers = {}
        self.pack_states = {}
        self.pending = {}
        self.retrying = set()
        self.dismissed = set()
        self.config_file = config_path()
        self._config_after = None
        self._config_ready = False
        self.sevenzip = find_sevenzip()
        self.sevenzip_codecs = sevenzip_codecs(self.sevenzip) if self.sevenzip else set()
        self.sevenzip_lz4 = "LZ4" in self.sevenzip_codecs
        self.ffmpeg = find_ffmpeg()

        self._build_ui()
        self._load_config()
        self._queue_count()
        self._refresh_tg_dl_btn()
        self._bind_config_persistence()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close)
        self._drop_ok = enable_file_drop(root, self._on_drop)
        if not self._drop_ok:
            self._log("[提示] 拖拽不可用, 请用“添加”按钮选择文件/文件夹。")
        self.root.after(120 if self.q.empty() else 10, self._drain_queue)

    def _load_config(self):
        try:
            data = json.loads(self.config_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, TypeError):
            data = {}
        if not isinstance(data, dict):
            data = {}

        values = data.get("values") if isinstance(data.get("values"), dict) else {}
        variables = {
            "auto_publish": self.var_publish,
            "site_url": self.var_site_url,
            "site_token": self.var_site_token,
            "site_auth_header": self.var_site_auth,
            "site_image_parallel": self.var_site_parallel,
            "baidu_enabled": self.var_baidu_enabled,
            "baidu_dir": self.var_baidu_dir,
            "bduss": self.var_bduss,
            "upload_block_mb": self.var_upload_block,
            "upload_timeout": self.var_upload_timeout,
            "upload_parallel": self.var_upload_parallel,
            "tg_id": self.var_tg_id,
            "tg_hash": self.var_tg_hash,
            "tg_phone": self.var_tg_phone,
            "tg_save": self.var_tg_save,
            "tg_type": self.var_tg_type,
            "tg_limit": self.var_tg_limit,
            "tg_parallel": self.var_tg_parallel,
            "tg_block": self.var_tg_block,
            "tg_speed": self.var_tg_speed,
            "tg_auto_pack": self.var_tg_auto_pack,
            "pack_password": self.var_pwd,
            "unzip_password": self.var_unzip_pwd,
            "strip": self.var_strip,
            "delete": self.var_delete,
            "avif": self.var_avif,
            "avif_quality": self.var_avif_q,
            "avif_speed": self.var_avif_speed,
            "avif_edge": self.var_avif_edge,
            "ffmpeg": self.var_ffmpeg,
        }
        for key, variable in variables.items():
            if key in values:
                try:
                    variable.set(values[key])
                except (tk.TclError, ValueError):
                    pass
        links = data.get("tg_links")
        if isinstance(links, str) and links:
            self.txt_tg_links.insert("1.0", links)
            self.txt_tg_links.edit_modified(False)
        entries = data.get("entries")
        if isinstance(entries, list):
            if isinstance(data.get("tg_entries"), list):
                self.tg_entries = {item for item in data["tg_entries"] if isinstance(item, str)}
            self.entries = [str(item) for item in entries if isinstance(item, str)]
        self._restore_failures(data)
        self._sync_list()
        self._config_ready = True

    def _bind_config_persistence(self):
        for variable in (
            self.var_publish, self.var_site_url, self.var_site_token, self.var_site_auth,
            self.var_site_parallel,
            self.var_baidu_enabled, self.var_baidu_dir, self.var_bduss, self.var_upload_block,
            self.var_upload_timeout, self.var_upload_parallel,
            self.var_tg_id, self.var_tg_hash, self.var_tg_phone,
            self.var_tg_save, self.var_tg_type, self.var_tg_limit, self.var_tg_parallel,
            self.var_tg_block, self.var_tg_speed,
            self.var_tg_auto_pack, self.var_pwd, self.var_unzip_pwd,
            self.var_strip, self.var_delete, self.var_avif,
            self.var_avif_q, self.var_avif_speed, self.var_avif_edge,
            self.var_ffmpeg,
        ):
            variable.trace_add("write", self._schedule_config_save)
        self.txt_tg_links.bind("<<Modified>>", self._on_tg_links_modified)

    def _on_tg_links_modified(self, _event=None):
        if self.txt_tg_links.edit_modified():
            self.txt_tg_links.edit_modified(False)
            self._schedule_config_save()

    def _schedule_config_save(self, *_args):
        if not self._config_ready:
            return
        if self._config_after is not None:
            try:
                self.root.after_cancel(self._config_after)
            except tk.TclError:
                pass
        self._config_after = self.root.after(500, self._save_config)

    def _save_config(self):
        self._config_after = None
        if not self._config_ready:
            return
        data = {
            "version": 1,
            "values": {
                "auto_publish": self.var_publish.get(),
                "site_url": self.var_site_url.get(),
                "site_token": self.var_site_token.get(),
                "site_auth_header": self.var_site_auth.get(),
                "site_image_parallel": self.var_site_parallel.get(),
                "baidu_enabled": self.var_baidu_enabled.get(),
                "baidu_dir": self.var_baidu_dir.get(),
                "bduss": self.var_bduss.get(),
                "upload_block_mb": self.var_upload_block.get(),
                "upload_timeout": self.var_upload_timeout.get(),
                "upload_parallel": self.var_upload_parallel.get(),
                "tg_id": self.var_tg_id.get(),
                "tg_hash": self.var_tg_hash.get(),
                "tg_phone": self.var_tg_phone.get(),
                "tg_save": self.var_tg_save.get(),
                "tg_type": self.var_tg_type.get(),
                "tg_limit": self.var_tg_limit.get(),
                "tg_parallel": self.var_tg_parallel.get(),
                "tg_block": self.var_tg_block.get(),
                "tg_speed": self.var_tg_speed.get(),
                "tg_auto_pack": self.var_tg_auto_pack.get(),
                "pack_password": self.var_pwd.get(),
                "unzip_password": self.var_unzip_pwd.get(),
                "strip": self.var_strip.get(),
                "delete": self.var_delete.get(),
                "avif": self.var_avif.get(),
                "avif_quality": self.var_avif_q.get(),
                "avif_speed": self.var_avif_speed.get(),
                "avif_edge": self.var_avif_edge.get(),
                "ffmpeg": self.var_ffmpeg.get(),
            },
            "tg_links": self.txt_tg_links.get("1.0", "end-1c"),
            "entries": list(self.entries),
            "pending": self.pending,
            "dismissed": sorted(self.dismissed),
            "failed": [entry for entry in self.entries if self.pack_states.get(entry) == "处理失败"],
            "failed_downloads": [e for e, state in self.transfers.items()
                                 if state in ("下载失败", "下载中断")],
            "active_downloads": [e for e, state in self.transfers.items()
                                 if state not in ("下载失败", "下载中断")],
            "tg_entries": sorted(self.tg_entries.intersection(self.entries)),
        }
        try:
            self.config_file.parent.mkdir(parents=True, exist_ok=True)
            temporary = self.config_file.with_suffix(".json.tmp")
            temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(temporary, self.config_file)
            try:
                os.chmod(self.config_file, 0o600)
            except OSError:
                pass
        except OSError as exc:
            self._log(f"[配置] 保存失败: {exc}")

    def _on_close(self):
        if self.tg_monitoring and self.tg_monitor_stop is not None:
            self.tg_monitor_stop.set()
        if self._config_after is not None:
            try:
                self.root.after_cancel(self._config_after)
            except tk.TclError:
                pass
        self._save_config()
        self.root.destroy()

    def _build_ui(self):
        pad = {"padx": 8, "pady": 5}

        footer = ttk.Frame(self.root, padding=(16, 10))
        footer.pack(side="bottom", fill="x")
        self.var_status = tk.StringVar(value="就绪")
        self.var_count = tk.StringVar(value="0 个任务")
        ttk.Label(footer, textvariable=self.var_count).pack(side="left", padx=(0, 16))
        self.btn_run = ttk.Button(footer, text="打包全部就绪项", command=self._run, width=17)
        self.btn_run.pack(side="right", ipady=4)
        self.btn_selected = ttk.Button(footer, text="打包选中项", command=self._run_selected)
        self.btn_selected.pack(side="right", padx=8, ipady=4)
        ttk.Label(footer, textvariable=self.var_status, anchor="w").pack(fill="x", expand=True)

        self.tabs = ttk.Notebook(self.root)
        self.tabs.pack(fill="both", expand=True, padx=12, pady=(12, 0))
        self.queue_tab = ttk.Frame(self.tabs, padding=8)
        settings = ttk.Frame(self.tabs, padding=8)
        self.tabs.add(self.queue_tab, text="下载与处理队列")
        self.tabs.add(settings, text="打包设置")
        self._build_baidu()

        panes = ttk.Panedwindow(self.queue_tab, orient="vertical")
        panes.pack(fill="both", expand=True)

        self._build_queue(panes)

        # ---- Telegram 下载 ----
        f_tg = ttk.LabelFrame(self.queue_tab, text="Telegram")
        f_tg.pack(before=panes, fill="x", pady=(0, 6))
        tg_row1 = ttk.Frame(f_tg)

        ttk.Label(tg_row1, text="api_id:").pack(side="left")
        self.var_tg_id = tk.StringVar()
        ttk.Entry(tg_row1, textvariable=self.var_tg_id, width=12).pack(side="left", padx=(2, 8))
        ttk.Label(tg_row1, text="api_hash:").pack(side="left")
        self.var_tg_hash = tk.StringVar()
        ttk.Entry(tg_row1, textvariable=self.var_tg_hash, width=26, show="*").pack(side="left", padx=2)
        login_row = ttk.Frame(f_tg)

        ttk.Label(login_row, text="手机号:").pack(side="left")
        self.var_tg_phone = tk.StringVar()
        ttk.Entry(login_row, textvariable=self.var_tg_phone, width=22).pack(side="left", padx=2)
        self.btn_tg_login = ttk.Button(login_row, text="登录", command=self._tg_login, width=7)
        self.btn_tg_login.pack(side="left", padx=(8, 2))
        self.var_tg_login = tk.StringVar(value="未登录")
        self.lbl_tg_login = ttk.Label(login_row, textvariable=self.var_tg_login, foreground="#666")
        self.lbl_tg_login.pack(side="left", padx=4)

        tg_row2 = ttk.Frame(f_tg)
        tg_row2.pack(fill="x", padx=8, pady=2)
        def toggle_account():
            if tg_row1.winfo_manager():
                tg_row1.pack_forget()
                login_row.pack_forget()
            else:
                tg_row1.pack(before=tg_row2, fill="x", padx=8, pady=2)
                login_row.pack(before=tg_row2, fill="x", padx=8, pady=2)

        ttk.Button(tg_row2, text="账号与登录", command=toggle_account).pack(side="right", padx=(8, 0))
        ttk.Label(tg_row2, text="频道或消息\n每行一个").pack(side="left", padx=(0, 6))
        self.txt_tg_links = tk.Text(tg_row2, height=2, width=32, wrap="word")
        self.txt_tg_links.pack(fill="x", pady=2)

        tg_row3 = ttk.Frame(f_tg)
        tg_row3.pack(fill="x", padx=8, pady=(2, 6))
        ttk.Label(tg_row3, text="保存到:").pack(side="left")
        self.var_tg_save = tk.StringVar(value=str(Path.home() / "Downloads" / "TG下载"))
        ttk.Entry(tg_row3, textvariable=self.var_tg_save).pack(side="left", fill="x", expand=True, padx=(2, 4))
        ttk.Button(tg_row3, text="浏览...", command=self._pick_tg_save, width=8).pack(side="left", padx=2)
        tg_row3 = ttk.Frame(f_tg)
        tg_row3.pack(fill="x", padx=8, pady=4)
        ttk.Label(tg_row3, text="类型:").pack(side="left", padx=(10, 2))
        self.var_tg_type = tk.StringVar(value="全部")
        ttk.Combobox(tg_row3, textvariable=self.var_tg_type, width=8,
                     values=["全部", "图片", "视频", "压缩包"],
                     state="readonly").pack(side="left")
        ttk.Label(tg_row3, text="上限:").pack(side="left", padx=(10, 2))
        self.var_tg_limit = tk.StringVar(value="0")
        ttk.Entry(tg_row3, textvariable=self.var_tg_limit, width=6).pack(side="left")
        ttk.Label(tg_row3, text="(0不限)", foreground="#666").pack(side="left", padx=2)
        self.var_tg_auto_pack = tk.BooleanVar(value=True)
        self.btn_tg_dl = ttk.Button(
            tg_row3,
            text="下载并处理" if self.var_tg_auto_pack.get() else "下载到队列",
            command=self._tg_download)
        self.btn_tg_dl.pack(side="right", padx=(8, 0))
        self.btn_tg_monitor = ttk.Button(
            tg_row3, text="开始监听新文件", command=self._toggle_tg_monitor
        )
        self.btn_tg_monitor.pack(side="right", padx=(4, 0))
        ttk.Checkbutton(tg_row3, text="下载后自动处理",
                        variable=self.var_tg_auto_pack,
                        command=self._refresh_tg_dl_btn).pack(side="right", padx=(4, 0))

        # 分块加速参数（始终启用，可按需调并发/分片/限速）
        tg_perf = ttk.Frame(f_tg)
        tg_perf.pack(fill="x", padx=8, pady=(0, 4))
        ttk.Label(tg_perf, text="分块并发:").pack(side="left", padx=(0, 2))
        self.var_tg_parallel = tk.StringVar(value="8")
        ttk.Spinbox(tg_perf, textvariable=self.var_tg_parallel, from_=1, to=16,
                    increment=1, width=4).pack(side="left")
        ttk.Label(tg_perf, text="(1-16)", foreground="#666").pack(side="left", padx=2)
        ttk.Label(tg_perf, text="分片:").pack(side="left", padx=(10, 2))
        self.var_tg_block = tk.StringVar(value="512")
        ttk.Combobox(tg_perf, textvariable=self.var_tg_block, width=6,
                     values=["128", "256", "512", "1024"],
                     state="readonly").pack(side="left")
        ttk.Label(tg_perf, text="KB", foreground="#666").pack(side="left", padx=2)
        ttk.Label(tg_perf, text="限速:").pack(side="left", padx=(10, 2))
        self.var_tg_speed = tk.StringVar(value="0")
        ttk.Entry(tg_perf, textvariable=self.var_tg_speed, width=6).pack(side="left")
        ttk.Label(tg_perf, text="MiB/s (0不限)", foreground="#666").pack(side="left", padx=2)
        ttk.Button(tg_perf, text="应用设置", command=self._apply_tg_settings).pack(side="right", padx=(8, 0))
        self.btn_tg_pause = ttk.Button(tg_perf, text="暂停下载", state="disabled",
                                       command=self._toggle_tg_pause)
        self.btn_tg_pause.pack(side="right", padx=4)

        # 下载进度行: 文字 + 进度条(按单个文件字节百分比)
        tg_row4 = ttk.Frame(f_tg)
        tg_row4.pack(fill="x", padx=8, pady=(2, 6))
        self.var_tg_prog_text = tk.StringVar(value="空闲")
        ttk.Label(tg_row4, textvariable=self.var_tg_prog_text,
                  foreground="#666", anchor="w").pack(side="left", fill="x", expand=True)
        self.tg_prog = ttk.Progressbar(tg_row4, mode="determinate",
                                       maximum=100, value=0, length=170)
        self.history_window = None
        self.history_button = ttk.Button(tg_row4, text="频道历史文件", state="disabled",
                                         command=self._open_history)
        self.history_button.pack(side="right", padx=4)
        self.tg_prog.pack(side="right", padx=(6, 0))
        if tg is None:
            self.var_tg_login.set("telethon 未安装")

        # ---- 密码 ----
        f_pwd = ttk.LabelFrame(settings, text="内层 7z 密码（留空则不加密）")
        f_pwd.pack(fill="x", **pad)
        self.var_pwd = tk.StringVar()
        self.entry_pwd = ttk.Entry(f_pwd, textvariable=self.var_pwd, show="*")
        self.entry_pwd.pack(side="left", fill="x", expand=True, padx=(8, 4), pady=8)
        self.var_show_pwd = tk.BooleanVar()
        ttk.Checkbutton(f_pwd, text="显示", variable=self.var_show_pwd,
                        command=self._toggle_pwd).pack(side="left", padx=4)
        ttk.Label(f_pwd, text="解压密码:").pack(side="left", padx=(12, 2))
        self.var_unzip_pwd = tk.StringVar()
        ttk.Entry(f_pwd, textvariable=self.var_unzip_pwd, show="*", width=14).pack(side="left")

        # ---- 选项 ----
        f_opt = ttk.LabelFrame(settings, text="图片和文件处理")
        f_opt.pack(fill="x", **pad)
        self.var_strip = tk.BooleanVar(value=True)
        ttk.Checkbutton(f_opt, text="去除图片备注/注释 (保留其它 exif)",
                        variable=self.var_strip).pack(anchor="w", padx=8, pady=3)
        self.var_delete = tk.BooleanVar(value=False)
        ttk.Checkbutton(f_opt, text="打包成功后删除原件 (文件夹 / 压缩包 / 散文件)",
                        variable=self.var_delete).pack(anchor="w", padx=8, pady=3)

        avif_row = ttk.Frame(f_opt)
        avif_row.pack(fill="x", padx=8, pady=3)
        self.var_avif = tk.BooleanVar(value=True)
        ttk.Checkbutton(avif_row, text="生成 web 用 avif 副本 (只转图片, 放『名字_web/』文件夹)",
                        variable=self.var_avif).pack(side="left")
        ttk.Label(avif_row, text="质量:").pack(side="left", padx=(10, 2))
        self.var_avif_q = tk.StringVar(value="80")
        qbox = ttk.Combobox(avif_row, textvariable=self.var_avif_q, width=6,
                            values=["40", "60", "80"], state="readonly")
        qbox.pack(side="left")
        ttk.Label(avif_row, text="40小 / 60均衡 / 80高清", foreground="#666").pack(side="left", padx=4)

        speed_row = ttk.Frame(f_opt)
        speed_row.pack(fill="x", padx=8, pady=(0, 3))
        ttk.Label(speed_row, text="转码速度:").pack(side="left")
        self.var_avif_speed = tk.StringVar(value="快")
        spd_box = ttk.Combobox(speed_row, textvariable=self.var_avif_speed, width=8,
                               values=["快", "均衡", "原画质"], state="readonly")
        spd_box.pack(side="left", padx=(4, 2))
        ttk.Label(speed_row, text="快=多线程加速(推荐) / 原画质=最慢最小",
                  foreground="#666").pack(side="left", padx=4)

        size_row = ttk.Frame(f_opt)
        size_row.pack(fill="x", padx=8, pady=(0, 3))
        ttk.Label(size_row, text="网页尺寸:").pack(side="left")
        self.var_avif_edge = tk.StringVar(value="长边1080")
        edge_box = ttk.Combobox(size_row, textvariable=self.var_avif_edge, width=10,
                                values=["长边1080", "长边1200", "长边1600", "长边2000", "原尺寸"],
                                state="readonly")
        edge_box.pack(side="left", padx=(4, 2))
        ttk.Label(size_row, text="按长边等比缩放, 只缩不放; 网页图 1080 够用",
                  foreground="#666").pack(side="left", padx=4)

        row = ttk.Frame(f_opt)
        row.pack(fill="x", padx=8, pady=4)
        ttk.Label(row, text="ffmpeg:").pack(side="left")
        self.var_ffmpeg = tk.StringVar(value=self.ffmpeg)
        ttk.Entry(row, textvariable=self.var_ffmpeg).pack(side="left", fill="x", expand=True, padx=4)
        ttk.Button(row, text="浏览...", command=self._pick_ffmpeg).pack(side="right")

        # ---- 状态 ----
        f_7z = ttk.Frame(settings)
        f_7z.pack(fill="x", **pad)
        if not self.sevenzip:
            lbl_7z_text = "7z: 未找到! 请安装 7-Zip-Zstandard (Linux 随包在 tool/bin/7z/linux/7zz)"
            lbl_7z_color = "red"
        elif not self.sevenzip_lz4:
            lbl_7z_text = ("7z: " + self.sevenzip +
                           "  [缺少 LZ4 编码器! 需要 7-Zip-Zstandard, 系统自带 p7zip/7zz 无法打包外层]")
            lbl_7z_color = "red"
        else:
            lbl_7z_text = "7z: " + self.sevenzip
            lbl_7z_color = "green"
        self.lbl_7z = ttk.Label(f_7z, text=lbl_7z_text, foreground=lbl_7z_color, wraplength=640)
        self.lbl_7z.pack(anchor="w")
        # ---- 日志 ----
        f_log = ttk.LabelFrame(panes, text="处理日志")
        panes.add(f_log, weight=1)
        self.txt = tk.Text(f_log, height=5, wrap="word", state="disabled")
        self.txt.pack(side="left", fill="both", expand=True, padx=(6, 0), pady=6)
        scroll = ttk.Scrollbar(f_log, command=self.txt.yview)
        scroll.pack(side="right", fill="y", pady=6)
        self.txt.configure(yscrollcommand=scroll.set)

        if not self.ffmpeg:
            self._log("[提示] 未找到 ffmpeg, 去备注步骤会跳过。需要时请手动指定 ffmpeg.exe。")

    # ---- 条目管理 ----
    def _build_queue(self, panes):
        # ---- 条目列表 ----
        f_in = ttk.LabelFrame(panes, text="统一队列")
        panes.add(f_in, weight=2)
        btns = ttk.Frame(f_in)
        btns.pack(fill="x", padx=8, pady=6)
        ttk.Button(btns, text="添加文件", command=self._add_files).pack(side="left")
        ttk.Button(btns, text="添加文件夹", command=self._add_folder).pack(side="left", padx=6)
        ttk.Button(btns, text="刷新状态", command=self._sync_list).pack(side="left")
        ttk.Button(btns, text="处理记录", command=self._show_records).pack(side="left", padx=6)
        self.btn_clear = ttk.Button(btns, text="清空待处理", command=self._clear_entries)
        self.btn_clear.pack(side="right")
        self.btn_remove = ttk.Button(btns, text="移除选中", command=self._remove_selected)
        self.btn_remove.pack(side="right", padx=6)
        self.btn_retry = ttk.Button(btns, command=self._retry_selected)
        self.btn_retry.pack(side="right")

        list_frame = ttk.Frame(f_in)
        list_frame.pack(fill="both", expand=True, padx=8, pady=6)
        self.lst = ttk.Treeview(list_frame, height=7, selectmode="extended", show="headings",
                                columns=("source", "status", "name", "directory"))
        for column, label, width in zip(self.lst["columns"], ("来源", "状态", "文件或文件夹", "所在目录"),
                                         (90, 225, 275, 265)):
            self.lst.heading(column, text=label)
            self.lst.column(column, width=width, stretch=column in ("name", "directory"))
        self.lst.tag_configure("error", foreground="#b42318")
        self.lst.tag_configure("active", foreground="#0864a6")
        self.lst.bind("<<TreeviewSelect>>", lambda _: self._queue_count())
        self.lst.bind("<Escape>", lambda _: self.lst.selection_remove(*self.lst.selection()))
        self.queue_popup = tk.Menu(self.root, tearoff=False)
        self.lst.bind("<Button-3>", self._queue_menu)
        self.lst.bind("<Delete>", lambda _: self._remove_selected())
        self.lst.bind("<Control-c>", lambda _: self._copy_paths())
        sb = ttk.Scrollbar(list_frame, command=self.lst.yview)
        sb.pack(side="right", fill="y")
        horizontal = ttk.Scrollbar(list_frame, orient="horizontal", command=self.lst.xview)
        horizontal.pack(side="bottom", fill="x")
        self.lst.pack(fill="both", expand=True)
        self.lst.configure(yscrollcommand=sb.set, xscrollcommand=horizontal.set)

        ttk.Label(f_in, foreground="#596778",
                  text="可拖入文件或文件夹，右键管理任务。Esc 取消选择，Ctrl+C 复制路径。GIF 原样打包，仅网站图集跳过。"
                  ).pack(anchor="w", padx=8, pady=(0, 6))

        upload_row = ttk.Frame(f_in)
        upload_row.pack(fill="x", padx=8, pady=(0, 6))
        ttk.Label(upload_row, text="上传进度").pack(side="left")
        self.queue_upload_prog = ttk.Progressbar(upload_row, mode="determinate",
                                                maximum=100, value=0, length=240)
        self.queue_upload_prog.pack(side="left", fill="x", expand=True, padx=6)
        ttk.Label(upload_row, textvariable=self.var_upload_pct, width=7,
                  anchor="e").pack(side="left")
        self.upload_bars.append(self.queue_upload_prog)

    def _build_baidu(self):
        tab = ttk.Frame(self.tabs, padding=16)
        self.tabs.add(tab, text="百度网盘与投稿")
        self.var_publish = tk.BooleanVar(value=False)
        self.var_site_url = tk.StringVar(value=os.environ.get("COSFAN_SITE_URL", ""))
        self.var_site_token = tk.StringVar(value=os.environ.get("COSFAN_INGEST_TOKEN", ""))
        self.var_site_auth = tk.StringVar(value="X-Ingest-Token")
        self.var_site_parallel = tk.StringVar(value="36")
        self.var_baidu_enabled = tk.BooleanVar(value=False)
        self.var_baidu_dir = tk.StringVar(value="/Cosfan")
        self.var_bduss = tk.StringVar(value=os.environ.get("COSFAN_BDUSS", ""))
        self.var_upload_block = tk.StringVar(value="32")
        self.var_upload_timeout = tk.StringVar(value="300")
        self.var_upload_parallel = tk.StringVar(value="4")
        self.var_upload_status = tk.StringVar(value="等待上传")
        self.var_upload_pct = tk.StringVar(value="空闲")
        self.upload_bars = []
        self.baidu_busy = False
        ttk.Checkbutton(tab, text="本地和 Telegram 打包成功后自动上传 .7z.lz4",
                        variable=self.var_baidu_enabled).pack(anchor="w")
        ttk.Label(tab, text="网盘目标目录").pack(anchor="w", pady=(14, 4))
        ttk.Entry(tab, textvariable=self.var_baidu_dir).pack(fill="x")
        ttk.Label(tab, text="BDUSS 或包含 BDUSS 的百度网盘 Cookie").pack(anchor="w", pady=(14, 4))
        ttk.Entry(tab, textvariable=self.var_bduss, show="*").pack(fill="x")
        ttk.Label(tab, text="凭证保存在本机配置文件（仅当前用户可读），也可用环境变量 COSFAN_BDUSS 提供。").pack(anchor="w")
        ttk.Label(tab, text="同名文件另存。失败时保留原件和本地成品，可在统一队列重试失败步骤。").pack(anchor="w", pady=8)
        ttk.Checkbutton(tab, text="上传后自动投稿到网站（永久分享、随机提取码、人工待审）",
                        variable=self.var_publish).pack(anchor="w")
        ttk.Label(tab, text="投稿需含 STOKEN 的网盘 Cookie。开启 AVIF 后附带本次图集，最多 300 张。").pack(anchor="w")
        site = ttk.Frame(tab)
        site.pack(fill="x", pady=6)
        ttk.Label(site, text="网站根地址").pack(side="left")
        ttk.Entry(site, textvariable=self.var_site_url).pack(side="left", fill="x", expand=True, padx=5)
        ttk.Label(site, text="采集密钥").pack(side="left")
        ttk.Entry(site, textvariable=self.var_site_token, show="*").pack(side="left", fill="x", expand=True, padx=5)
        auth_row = ttk.Frame(tab)
        auth_row.pack(fill="x", pady=(0, 6))
        ttk.Label(auth_row, text="投稿授权头").pack(side="left")
        ttk.Combobox(auth_row, textvariable=self.var_site_auth, width=20, state="readonly",
                     values=("X-Ingest-Token", "X-API-Key", "Authorization: Bearer")).pack(side="left", padx=5)
        ttk.Label(auth_row, text="图集并发").pack(side="left", padx=(10, 0))
        ttk.Spinbox(auth_row, textvariable=self.var_site_parallel, from_=1, to=36,
                    increment=1, width=4).pack(side="left", padx=5)
        ttk.Label(auth_row, text="授权头三选一，与网站后台 ingest_token 为同一密钥。",
                  foreground="#666").pack(side="left", padx=4)
        ttk.Label(tab, text="采集密钥保存在本机配置文件，也可用环境变量 COSFAN_INGEST_TOKEN 提供。").pack(anchor="w")
        chunk_row = ttk.Frame(tab)
        chunk_row.pack(fill="x", pady=(6, 0))
        ttk.Label(chunk_row, text="分片大小 (MB)").pack(side="left")
        ttk.Combobox(chunk_row, textvariable=self.var_upload_block, width=6,
                     values=("32", "16", "8", "4")).pack(side="left", padx=5)
        ttk.Label(chunk_row, text="百度上限：超级会员 32 / 会员 16 / 普通 4；文件至少切成 2 片。",
                  foreground="#666").pack(side="left", padx=4)
        net_row = ttk.Frame(tab)
        net_row.pack(fill="x", pady=(4, 0))
        ttk.Label(net_row, text="超时 (秒)").pack(side="left")
        ttk.Spinbox(net_row, textvariable=self.var_upload_timeout, from_=MIN_TIMEOUT, to=MAX_TIMEOUT,
                    increment=300, width=7).pack(side="left", padx=5)
        ttk.Label(net_row, text="单文件并发").pack(side="left", padx=(10, 0))
        ttk.Combobox(net_row, textvariable=self.var_upload_parallel, width=4,
                     values=("4", "3", "2", "1"), state="readonly").pack(side="left", padx=5)
        ttk.Label(net_row, text=f"同时上传 {FILE_PARALLEL} 个文件，连接重置时自动拆片降并发重试。",
                  foreground="#666").pack(side="left", padx=4)
        row = ttk.Frame(tab)
        row.pack(fill="x", pady=8)
        ttk.Button(row, text="检查授权", command=self._baidu_action).pack(side="left")
        ttk.Button(row, text="选择成品补传 / 补交", command=lambda: self._baidu_action(True)).pack(side="left", padx=8)
        prog_row = ttk.Frame(tab)
        prog_row.pack(fill="x")
        ttk.Label(prog_row, textvariable=self.var_upload_status, wraplength=520, anchor="w").pack(
            side="left", fill="x", expand=True)
        self.upload_prog = ttk.Progressbar(prog_row, mode="determinate", maximum=100, value=0, length=200)
        self.upload_prog.pack(side="right", padx=(8, 0))
        ttk.Label(prog_row, textvariable=self.var_upload_pct, width=7, anchor="e").pack(side="right", padx=(8, 0))
        self.upload_bars.append(self.upload_prog)

    def _drive(self):
        raw = self.var_upload_block.get().strip() or "32"
        try:
            megabytes = int(raw)
        except ValueError:
            raise ValueError("分片大小需为 1-32 之间的整数（MB）") from None
        if not 1 <= megabytes <= 32:
            raise ValueError("分片大小需在 1-32 MB 之间")
        timeout_raw = self.var_upload_timeout.get().strip()
        try:
            timeout = float(timeout_raw) if timeout_raw else None
        except ValueError:
            raise ValueError(f"超时时间需为 {MIN_TIMEOUT}-{MAX_TIMEOUT} 之间的数字（秒）") from None
        if timeout is not None and not MIN_TIMEOUT <= timeout <= MAX_TIMEOUT:
            raise ValueError(f"超时时间需在 {MIN_TIMEOUT}-{MAX_TIMEOUT} 秒之间")
        parallel_raw = self.var_upload_parallel.get().strip()
        try:
            parallel = int(parallel_raw) if parallel_raw else None
        except ValueError:
            raise ValueError("并发连接需为 1-4 之间的整数") from None
        if parallel is not None and not 1 <= parallel <= 4:
            raise ValueError("并发连接需在 1-4 之间")
        return BaiduDrive(self.var_bduss.get(), self.var_baidu_dir.get(),
                          block_size=megabytes * 1024**2, timeout=timeout, parallel=parallel)

    def _review_site(self, endpoint):
        raw = self.var_site_parallel.get().strip() or "36"
        try:
            parallel = int(raw)
        except ValueError:
            raise ValueError("图集并发需为 1-36 之间的整数") from None
        if not 1 <= parallel <= 36:
            raise ValueError("图集并发需为 1-36 之间的整数")
        return ReviewSite(endpoint, self.var_site_token.get(),
                          auth=self.var_site_auth.get(), image_parallel=parallel)

    def _delivery(self, manual=False):
        if not manual and not self.var_baidu_enabled.get():
            if self.var_publish.get():
                raise ValueError("自动投稿需要百度分享链接，请先开启自动上传或关闭自动投稿")
            return None
        drive = self._drive()
        site = None
        if self.var_publish.get():
            if not drive.can_share:
                raise ValueError("创建分享需要网盘 Cookie 中的 BDUSS 和 STOKEN")
            site = self._review_site(self.var_site_url.get())
        return Delivery(drive, site, self.config_file.parent)

    def _show_upload_progress(self, pct):
        pct = max(0.0, min(100.0, pct))
        for bar in self.upload_bars:
            bar["value"] = pct
        self.var_upload_pct.set(f"{pct:.0f}%")

    def _upload_progress(self, message, entry=None):
        pct = upload_percent(message)
        if pct is None and message:
            self._log(message)
        self.q.put(("upload_progress", (message, pct, entry)))

    def _baidu_action(self, retry=False):
        if self.baidu_busy:
            return
        try:
            drive = self._delivery(manual=True) if retry else self._drive()
        except ValueError as exc:
            messagebox.showerror("百度网盘", str(exc))
            return
        paths = ()
        if retry:
            paths = filedialog.askopenfilenames(title="选择需要上传的成品",
                                                filetypes=[("打包成品", "*.7z.lz4")])
            if not paths:
                return
        self.baidu_busy = True
        self.var_upload_status.set("等待上传…" if retry else "检查授权中…")
        if retry:
            self._show_upload_progress(0)

        def work():
            try:
                if not retry:
                    self._upload_progress(f"授权有效，剩余空间 {_fmt_size(drive.check())}")
                    return
                def send_one(path):
                    try:
                        title = Path(path).name.removesuffix(".7z.lz4")
                        result = drive.send(path, title, [], self._upload_progress, retry=True)
                        uploaded(config_path().parent, path)
                        cleanup_after_delivery(
                            path, web_dir_for_output(path),
                            delivered=bool(getattr(drive, "site", None)), log=self._log)
                        self.q.put(("delivery_done", str(Path(path).resolve())))
                        self._log(result)
                    except Exception as exc:
                        self._log(f"[百度网盘] 补传失败 {path}，{exc}")
                        return False
                    return True

                with ThreadPoolExecutor(max_workers=FILE_PARALLEL, thread_name_prefix="baidu-manual") as pool:
                    failed = len(paths) - sum(pool.map(send_one, paths))
                self._upload_progress(f"补传成功 {len(paths)-failed} 个，失败 {failed} 个")
            except Exception as exc:
                self._upload_progress(f"授权检查失败，{exc}")
            finally:
                self.q.put(("baidu_idle", None))

        threading.Thread(target=work, daemon=True).start()

    def _remote_directory(self):
        return PurePosixPath("/" + self.var_baidu_dir.get().strip().replace("\\", "/").lstrip("/"))

    def _read_receipt(self, output):
        name = Delivery.receipt_name(output, self._remote_directory())
        return json.loads((self.config_file.parent / "deliveries" / name).read_text(encoding="utf8"))

    def _delivery_failure(self, output):
        try:
            return Delivery.next_stage(self._read_receipt(output)) + "失败"
        except (ValueError, OSError, TypeError, AttributeError):
            return "上传或投稿失败"

    def _restore_failures(self, data):
        self.dismissed = set(data.get("dismissed", []))
        for entry in data.get("failed", []):
            if entry in self.entries:
                self.pack_states[entry] = "处理失败"
        for entry in data.get("failed_downloads", []):
            self._transfer_state(entry, "下载失败")
        for entry in data.get("active_downloads", []):
            if entry not in self.transfers:
                self._transfer_state(entry, "下载中断")
        saved = dict(data["pending"]) if isinstance(data.get("pending"), dict) else {}
        try:
            pending = pending_outputs(self.config_file.parent)
        except (OSError, sqlite3.Error) as exc:
            self._log(f"无法读取处理记录 {exc}")
            pending = []
        for entry, output in pending:
            if output in self.dismissed or output in saved.values():
                continue
            # Older versions removed all failed deliveries from the queue.
            existing = next((e for e in self.entries if input_key(e) == input_key(entry)), entry)
            saved.setdefault(existing, output)
        for entry, output in saved.items():
            if entry not in self.entries:
                self.entries.append(entry)
            self.pending[entry] = output
            self.pack_states[entry] = self._delivery_failure(output)

    def _retryable(self, entry):
        if entry in self.retrying:
            return False
        if entry in self.pending:
            return True
        if self.transfers.get(entry) in ("下载失败", "下载中断"):
            return self.tg_monitoring or not self.tg_busy
        return self.pack_states.get(entry) == "处理失败" and (
            not self.running or self.tg_monitoring or input_key(entry) in self.pack_queue.attempted
        )

    def _retry_selected(self, entry=None):
        selected = [entry] if entry is not None else (self.lst.selection() or self.lst.get_children())
        failed = [e for e in selected if self._retryable(e)]
        if not failed:
            self._log("没有可重试的失败任务。可取消选择后重试全部失败项。")
            return
        deliveries = {e: self.pending[e] for e in failed if e in self.pending}
        downloads = [e for e in failed if e in self.transfers]
        local = [e for e in failed if e not in deliveries and e not in downloads]
        if deliveries:
            self._retry_deliveries(deliveries)
        if downloads:
            if self.tg_monitoring:
                self.history_requests.put(("retry", downloads))
            else:
                self._tg_download(retry_paths=downloads, extra_entries=local)
                return
        if local:
            if self.running:
                for entry in local:
                    if self.pack_queue.put(entry):
                        self.pack_states[entry] = "等待重试"
                    else:
                        self._log(f"未加入重试队列，请稍后重试 {entry}")
                self._sync_list()
            else:
                self._start_pack(local, source="失败重试", clear_log=False)

    def _retry_deliveries(self, deliveries):
        # Read each original destination before starting any external operation.
        tasks = {}
        for entry, output in deliveries.items():
            try:
                record = self._read_receipt(output)
                needs_site = bool(record.get("site", self.var_publish.get()) or record.get("share"))
                site = None
                cloud = None
                if not record.get("share"):
                    if not self.var_bduss.get().strip() or (needs_site and not self._drive().can_share):
                        value = simpledialog.askstring("继续上传", "请输入网盘 Cookie（投稿需含 BDUSS 和 STOKEN）",
                                                       show="*", parent=self.root)
                        if not value:
                            return
                        self.var_bduss.set(value)
                    cloud = self._drive()
                    if needs_site and not cloud.can_share:
                        raise ValueError("创建分享需要 BDUSS 和 STOKEN")
                if needs_site:
                    endpoint = record.get("site") or self.var_site_url.get()
                    if endpoint.rstrip("/") != self.var_site_url.get().strip().rstrip("/"):
                        raise ValueError("网站地址已变化，请恢复任务原来的网站地址")
                    if not self.var_site_token.get().strip():
                        token = simpledialog.askstring("继续投稿", "请输入网站采集密钥", show="*", parent=self.root)
                        if not token:
                            return
                        self.var_site_token.set(token)
                    site = self._review_site(endpoint)
                tasks[entry] = Delivery(cloud, site, self.config_file.parent, directory=self._remote_directory())
            except (ValueError, OSError) as exc:
                self._log(f"[无法重试] {output} · 请检查成品、网盘目录和原任务记录。{exc}")
        if not tasks:
            return
        self.retrying.update(tasks)
        for entry in tasks:
            self.pack_states[entry] = "等待重试"
        self._sync_list()

        def retry_one(entry):
            drive = tasks[entry]
            output = deliveries[entry]

            def report(message):
                self._upload_progress(message, entry)
                if message.startswith(("正在", "上传待审")):
                    self.q.put(("pack_state", (entry, message[:24])))

            try:
                self.q.put(("pack_state", (entry, "继续上传或投稿")))
                self._log(f"[继续] {output}")
                result = drive.send(output, "", [], report, retry=True, require_receipt=True)
                uploaded(self.config_file.parent, output)
                cleanup_after_delivery(
                    output, web_dir_for_output(output),
                    delivered=bool(getattr(drive, "site", None)), log=self._log)
                self.q.put(("delivery_done", str(Path(output).resolve())))
                self._log(f"[完成] {result}")
                report(result)
            except Exception as exc:
                self.q.put(("delivery_failed", (entry, output)))
                self._log(f"[重试失败] {output} · {exc}")

        def work():
            with ThreadPoolExecutor(max_workers=FILE_PARALLEL, thread_name_prefix="baidu-retry") as pool:
                list(pool.map(retry_one, tasks))

        threading.Thread(target=work, daemon=True).start()

    def _queue_row(self, entry, source, status, name=None):
        path = Path(entry)
        values = (source, status, name or path.name, str(path.parent))
        if not self.lst.exists(entry):
            self.lst.insert("", "end", iid=entry)
        self.lst.item(entry, values=values)
        self._style_row(entry, status)

    def _style_row(self, entry, status):
        if status.endswith(("失败", "中断", "不存在", "不完整")):
            tag = "error"
        elif status.startswith(("下载中", "上传中", "处理中")):
            tag = "active"
        else:
            tag = ""
        self.lst.item(entry, tags=(tag,) if tag else ())

    def _inspect_entry(self, entry):
        path = Path(entry)
        status = self.pack_states.get(entry, "待处理")
        if entry in self.pending:
            if not Path(self.pending[entry]).is_file():
                status = "成品不存在"
        elif not path.exists():
            status = "文件不存在"
        else:
            try:
                volumes = discover_volumes(path)
                if volumes:
                    return status, f"{volumes.name}（{len(volumes.files)} 卷）"
            except (OSError, ValueError):
                status = "分卷不完整"
        return status, path.name

    def _sync_list(self):
        statuses = {}
        current = set(self.entries)
        self.tg_entries.intersection_update(current)
        for entry in self.lst.get_children():
            if entry not in current and entry not in self.transfers:
                self.lst.delete(entry)
        for entry in self.entries:
            if entry in self.transfers:
                continue
            status, name = self._inspect_entry(entry)
            statuses[entry] = status
            self._queue_row(entry, "Telegram" if entry in self.tg_entries else "本地", status, name)
        self._queue_count()
        self._schedule_config_save()
        return statuses

    def _pack_candidates(self):
        return {e for e in self.entries if e not in self.transfers and e not in self.pending
                and e not in self.retrying and not self.pack_states.get(e, "").endswith("失败")}

    def _queue_count(self):
        selected = self.lst.selection()
        failures = {e for e, state in self.transfers.items() if state in ("下载失败", "下载中断")}
        downloading = len(self.transfers) - len(failures)
        candidates = self._pack_candidates()
        failures.update(e for e in self.entries if e not in self.transfers
                        and e not in self.retrying and e not in candidates)
        self.var_count.set(f"下载队列 {downloading} · 处理队列 {len(candidates)} · 失败 {len(failures)} · 已选 {len(selected)}")
        self.btn_run.configure(state="normal" if candidates and not self.running else "disabled")
        self.btn_selected.configure(state="normal" if not self.running and
                                    candidates.intersection(selected) else "disabled")
        self.btn_clear.configure(state="normal" if candidates and not self.running else "disabled")
        self.btn_remove.configure(state="normal" if any(map(self._removable, selected)) else "disabled")
        retry = failures.intersection(selected) if selected else failures
        self.btn_retry.configure(text="重试选中失败项" if selected else "重试全部失败项",
                                 state="normal" if any(map(self._retryable, retry)) else "disabled")

    def _mark_queued(self, entries):
        for entry in entries:
            self.pack_states[entry] = "待处理"
            if self.lst.exists(entry):
                self.lst.set(entry, "status", "待处理")
                self._style_row(entry, "待处理")
        self._queue_count()

    def _transfer_state(self, entry, status):
        if status is None:
            self.transfers.pop(entry, None)
            if self.lst.exists(entry):
                self.lst.delete(entry)
        else:
            self.transfers[entry] = status
            self._queue_row(entry, "Telegram", status)
        self._queue_count()
        if status in (None, "下载失败", "下载中断", "等待同组文件", "等待下载", "下载中") \
                or (status and status.startswith("已暂停")):
            self._schedule_config_save()

    def _copy_paths(self):
        paths = self.lst.selection()
        if paths:
            self.root.clipboard_clear()
            self.root.clipboard_append("\n".join(paths))

    def _open_directory(self, entry):
        import sys
        folder = str(Path(entry).parent)
        try:
            if os.name == "nt":
                os.startfile(folder)
            else:
                subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", folder])
        except OSError as exc:
            messagebox.showerror("打开目录", str(exc))

    def _can_prioritize(self, row):
        if (row not in self.entries or row in self.pending or self._waiting_for_download(Path(row))
                or self.pack_states.get(row) == "处理失败" or not Path(row).exists()):
            return False
        return not self.running or self.pack_queue.prioritize(row, check_only=True)

    def _prioritize(self, row):
        if not self._can_prioritize(row):
            return
        if self.running and not self.pack_queue.prioritize(row):
            return
        self.entries.remove(row)
        self.entries.insert(0, row)
        self.lst.move(row, "", 0)
        self.lst.see(row)
        self._schedule_config_save()
        self._log(f"[优先处理] {row}")

    def _queue_menu(self, event):
        row = self.lst.identify_row(event.y)
        if row and row not in self.lst.selection():
            self.lst.selection_set(row)
        elif not row:
            self.lst.selection_remove(*self.lst.selection())
        selected = self.lst.selection()
        self._queue_count()
        ready = not self.running and bool(self._pack_candidates().intersection(selected))
        menu = self.queue_popup
        menu.delete(0, "end")
        menu.add_command(label="优先处理", command=lambda: self._prioritize(row),
                         state="normal" if row and self._can_prioritize(row) else "disabled")
        menu.add_command(label="单个重试", command=lambda: self._retry_selected(row),
                         state="normal" if row and self._retryable(row) else "disabled")
        menu.add_command(label="重试选中失败项", command=self._retry_selected,
                         state="normal" if any(self._retryable(p) for p in selected) else "disabled")
        menu.add_command(label="处理选中项", state="normal" if ready else "disabled",
                         command=self._run_selected)
        menu.add_command(label="打开所在目录", state="normal" if row else "disabled",
                         command=lambda: self._open_directory(row))
        menu.add_command(label="复制路径", state="normal" if selected else "disabled",
                         command=self._copy_paths)
        menu.add_separator()
        menu.add_command(label="添加文件", command=self._add_files)
        menu.add_command(label="添加文件夹", command=self._add_folder)
        menu.add_command(label="查看处理记录", command=self._show_records)
        menu.add_separator()
        menu.add_command(label="从队列移除", command=self._remove_selected,
                         state="normal" if any(self._removable(p) for p in selected) else "disabled")
        menu.add_command(label="清空待处理", command=self._clear_entries,
                         state="disabled" if self.running else "normal")
        try:
            menu.tk_popup(event.x_root, event.y_root)
        finally:
            menu.grab_release()

    def _show_records(self):
        with history(self.config_file.parent) as db:
            rows = db.execute("""SELECT updated, status, path, output FROM sources JOIN jobs USING(digest)
                                 ORDER BY updated DESC LIMIT 1000""").fetchall()
        window = tk.Toplevel(self.root)
        window.title("本地和 Telegram 处理记录 · 最近 1000 个来源")
        tree = ttk.Treeview(window, columns=("time", "status", "path", "output"), show="headings")
        for column, label, width in zip(tree["columns"], ("时间", "状态", "原文件", "成品"),
                                         (150, 100, 350, 350)):
            tree.heading(column, text=label)
            tree.column(column, width=width)
        scroll = ttk.Scrollbar(window, command=tree.yview)
        tree.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        tree.pack(fill="both", expand=True)
        for row in rows:
            tree.insert("", "end", values=row)

    def _waiting_for_download(self, path):
        key = input_key(path)
        return any(input_key(item) == key or path in Path(item).parents for item in self.transfers)

    def _add_paths(self, paths, from_tg=False):
        added = 0
        groups = {input_key(e) for e in self.entries}
        for raw in paths:
            name = str(raw).strip().strip('"')
            if not name:
                continue
            path = Path(name).absolute()
            try:
                if path.is_dir():
                    files = list_target_files(path)
                    if files and all(is_archive(f) for f in files) and not any(p.is_dir() for p in path.iterdir()):
                        candidates = files
                    else:
                        candidates = [path]
                elif packable(path):
                    candidates = [path]
                else:
                    continue
            except OSError as exc:
                self._log(str(exc))
                continue
            for candidate in candidates:
                key = input_key(candidate)
                if key in groups:
                    continue
                if not from_tg and self._waiting_for_download(candidate):
                    self._log(f"[跳过] Telegram 尚未下载齐全 {candidate}")
                    continue
                self.entries.append(str(candidate))
                if from_tg:
                    self.tg_entries.add(str(candidate))
                if not from_tg and self.tg_monitoring and self.tg_stream_active:
                    self.pack_queue.put(str(candidate))
                groups.add(key)
                added += 1
        self._sync_list()
        if added:
            self._log(f"已添加 {added} 个条目。")

    def _on_drop(self, paths):
        # ctypes 回调线程里只入队, UI 操作留给 _drain_queue 在主线程做
        self.q.put(("drop", list(paths)))

    def _add_files(self):
        files = filedialog.askopenfilenames(title="选择文件 (图片 / 压缩包 / 其它)")
        if files:
            self._add_paths(files)

    def _add_folder(self):
        d = filedialog.askdirectory(title="选择文件夹")
        if d:
            self._add_paths([d])

    def _removable(self, entry):
        if entry in self.retrying:
            return False
        if entry in self.transfers:
            return self.transfers[entry] in ("下载失败", "下载中断") or not self.tg_busy
        return not self.running

    def _remove_selected(self):
        remove = {e for e in self.lst.selection() if self._removable(e)}
        self.entries[:] = [e for e in self.entries if e not in remove]
        for entry in remove:
            if entry in self.pending:
                self.dismissed.add(self.pending.pop(entry))
            self.transfers.pop(entry, None)
            self.pack_states.pop(entry, None)
        self._sync_list()

    def _clear_entries(self):
        if self.running:
            self._log("正在处理，暂不能清空队列。")
            return
        remove = self._pack_candidates()
        if not remove or not messagebox.askyesno("清空待处理", f"从队列移除 {len(remove)} 项？磁盘文件将保留。"):
            return
        self.entries[:] = [e for e in self.entries if e not in remove]
        self.pack_states = {e: state for e, state in self.pack_states.items() if e in self.entries}
        self._sync_list()

    def _toggle_pwd(self):
        self.entry_pwd.configure(show="" if self.var_show_pwd.get() else "*")

    def _pick_ffmpeg(self):
        f = filedialog.askopenfilename(
            title="选择 ffmpeg.exe",
            filetypes=[("ffmpeg", "ffmpeg.exe"), ("可执行文件", "*.exe"), ("全部", "*.*")],
        )
        if f:
            self.var_ffmpeg.set(f)

    # ---- Telegram 下载 ----
    def _pick_tg_save(self):
        d = filedialog.askdirectory(title="选择 Telegram 下载保存目录")
        if d:
            self.var_tg_save.set(d)

    def _tg_perf_settings(self):
        """校验并返回 (分块并发, 分片字节数, 限速字节/秒)。"""
        if tg is None:
            raise ValueError("telethon 未安装, 请联系维护者。")
        raw = self.var_tg_parallel.get().strip() or "8"
        try:
            parallel = int(raw)
        except ValueError:
            raise ValueError("TG 分块并发需为 1-16 之间的整数") from None
        if not 1 <= parallel <= tg.MAX_PREFETCH_WIDTH:
            raise ValueError(f"TG 分块并发需为 1-{tg.MAX_PREFETCH_WIDTH} 之间的整数")

        raw_block = self.var_tg_block.get().strip() or "512"
        try:
            block_kb = int(raw_block)
        except ValueError:
            raise ValueError("TG 分片大小需为 128-1024 KB 之间的整数") from None
        if not tg.MIN_BLOCK_SIZE // 1024 <= block_kb <= tg.MAX_BLOCK_SIZE // 1024 or block_kb % 4:
            raise ValueError("TG 分片大小需为 128-1024 KB 之间的整数（4KB 对齐）")

        raw_speed = self.var_tg_speed.get().strip() or "0"
        try:
            speed_mib = float(raw_speed)
        except ValueError:
            raise ValueError("TG 限速需为不小于 0 的数字（MiB/s，0 表示不限）") from None
        if not math.isfinite(speed_mib) or speed_mib < 0:
            raise ValueError("TG 限速需为不小于 0 的数字（MiB/s，0 表示不限）")
        return parallel, block_kb * 1024, int(speed_mib * 1024**2)

    def _apply_tg_settings(self):
        try:
            parallel, block_size, speed_limit = self._tg_perf_settings()
        except ValueError as exc:
            messagebox.showerror("Telegram 下载设置", str(exc))
            return
        note = f"{parallel} 路并发，分片 {block_size // 1024}KB" + (
            f"，限速 {speed_limit / 1024**2:.2f} MiB/s" if speed_limit else "，不限速")
        client = self.tg_active_client
        applied = False
        if client is not None and self.tg_busy:
            try:
                applied = client.apply_settings(prefetch_width=parallel, block_size=block_size,
                                                speed_limit=speed_limit)
            except ValueError as exc:
                messagebox.showerror("Telegram 下载设置", str(exc))
                return
        if applied:
            self._log(f"[TG] 已应用新设置：{note}（分片大小从下一个文件开始生效）")
        else:
            self._log(f"[TG] 设置已保存：{note}，开始下载后生效")

    def _tg_client(self):
        """用 GUI 输入构造 TGClient; 凭证缺失抛 ValueError。"""
        if tg is None:
            raise ValueError("telethon 未安装, 请联系维护者。")
        parallel, block_size, speed_limit = self._tg_perf_settings()
        client = tg.TGClient(
            self.var_tg_id.get().strip(),
            self.var_tg_hash.get().strip(),
            self.var_tg_phone.get().strip(),
            tg.DEFAULT_SESSION_DIR / "session",
            self._log, state_dir=config_path().parent,
            prefetch_width=parallel,
            block_size=block_size,
            speed_limit=speed_limit,
            task_callback=lambda path, state: self.q.put(("transfer", (path, state))),
            cooldown_callback=lambda until: self.q.put(("tg_wait", until)),
        )
        self.tg_control = client.control
        self.tg_active_client = client
        return client

    def _toggle_tg_pause(self):
        control = self.tg_control
        if control is None or not self.tg_busy:
            return
        if control.paused:
            control.resume()
            self.tg_paused = False
            self.btn_tg_pause.configure(text="暂停下载")
            self.var_tg_prog_text.set("下载中..." if not self.tg_monitoring else "监听中，等待新文件...")
            self._log("[TG] 已继续下载")
        else:
            control.pause()
            self.tg_paused = True
            self.btn_tg_pause.configure(text="继续下载")
            self.var_tg_prog_text.set("已暂停")
            self._log("[TG] 已暂停下载，已下载的进度会保留")

    def _ask_code_on_main(self, kind):
        """主线程弹窗问验证码/密码, 结果放 code_answer 供工作线程取。"""
        if kind == "password":
            ans = simpledialog.askstring("两步验证", "请输入账号两步验证密码:",
                                         show="*", parent=self.root)
        else:
            ans = simpledialog.askstring("验证码", "请输入 Telegram 发来的验证码:",
                                         parent=self.root)
        self.code_answer.put(ans or "")

    def _wait_answer(self):
        """工作线程调用: 等待主线程把验证码/密码放进队列。"""
        return self.code_answer.get()

    def _tg_login(self):
        if self.tg_busy:
            return
        try:
            client = self._tg_client()
        except Exception as exc:  # noqa: BLE001
            messagebox.showerror("Telegram", str(exc))
            return
        self.tg_busy = True
        self._queue_count()
        self.btn_tg_login.configure(state="disabled", text="登录中...")
        self.var_tg_login.set("连接中...")
        self._log("[TG] 正在检查登录状态...")

        def code_cb():
            self.q.put(("ask_code", "code"))   # 通知主线程弹窗
            return self._wait_answer()          # 阻塞等用户输入

        def pwd_cb():
            self.q.put(("ask_code", "password"))
            return self._wait_answer()

        def work():
            try:
                client.login(code_cb, pwd_cb)
                self.q.put(("tg_login_ok", "登录成功"))
            except Exception as exc:  # noqa: BLE001
                self.q.put(("tg_login_fail", str(exc)[:200]))

        threading.Thread(target=work, daemon=True).start()

    def _refresh_tg_dl_btn(self):
        if self.tg_busy:
            return
        text = "下载并处理" if self.var_tg_auto_pack.get() else "下载到队列"
        self.btn_tg_dl.configure(text=text)

    def _open_history(self):
        if self.history_window and self.history_window.winfo_exists():
            self.history_window.lift()
            return
        window = self.history_window = tk.Toplevel(self.root)
        window.title("频道历史文件 · 每次读取每个频道的 100 条消息")
        controls = ttk.Frame(window)
        controls.pack(fill="x", padx=8, pady=8)
        self.history_buttons = {}
        for action, label in (("first", "最新一页"), ("more", "加载更早"),
                              ("refresh", "刷新状态"), ("download", "下载并处理选中项")):
            button = ttk.Button(controls, text=label, command=lambda a=action: self._request_history(a))
            button.pack(side="left", padx=3)
            self.history_buttons[action] = button
        self.history_hint = ttk.Label(controls)
        self.history_hint.pack(side="right")
        tree = self.history_tree = ttk.Treeview(window, columns=("chat", "id", "name", "size", "status"),
                                                 show="headings", height=18, selectmode="extended")
        for column, label, width in zip(tree["columns"], ("频道", "消息", "文件名", "大小", "状态"),
                                         (180, 75, 340, 90, 105)):
            tree.heading(column, text=label)
            tree.column(column, width=width)
        scroll = ttk.Scrollbar(window, command=tree.yview)
        tree.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right", fill="y")
        tree.pack(fill="both", expand=True)
        popup = tk.Menu(window, tearoff=False)
        popup.add_command(label="下载并处理选中项", command=lambda: self._request_history("download"))
        popup.add_command(label="刷新状态", command=lambda: self._request_history("refresh"))

        def show_menu(event):
            row = tree.identify_row(event.y)
            if not row or self.history_buttons["download"].instate(["disabled"]):
                return
            if row not in tree.selection():
                tree.selection_set(row)
            try:
                popup.tk_popup(event.x_root, event.y_root)
            finally:
                popup.grab_release()

        tree.bind("<Button-3>", show_menu)
        self._request_history("first")

    def _request_history(self, action):
        keys = [tuple(map(int, item.split("/"))) for item in self.history_tree.selection()]
        if action == "download" and not keys:
            self.history_hint.configure(text="请先选择文件，可多选")
            return
        for button in self.history_buttons.values():
            button.configure(state="disabled")
        self.history_hint.configure(text="正在读取…" if action != "download" else "正在加入下载队列…")
        self.history_requests.put((action, keys))

    def _show_history(self, payload):
        if not self.history_window or not self.history_window.winfo_exists():
            return
        for button in self.history_buttons.values():
            button.configure(state="normal")
        if isinstance(payload, str):
            self.history_hint.configure(text=payload[:40])
            return
        rows, more = payload
        tree = self.history_tree
        selection = set(tree.selection())
        position = tree.yview()[0]
        tree.delete(*tree.get_children())
        for (chat, mid), channel, name, size, status in rows:
            item = f"{chat}/{mid}"
            tree.insert("", "end", iid=item, values=(channel, mid, name, _fmt_size(size), status))
            if item in selection:
                tree.selection_add(item)
        tree.yview_moveto(position)
        if not more:
            self.history_buttons["more"].configure(state="disabled")
        self.history_hint.configure(text=f"{len(rows)} 个文件 · 按监听类型筛选")

    def _toggle_tg_monitor(self):
        if self.tg_monitoring:
            self.btn_tg_monitor.configure(state="disabled", text="正在停止...")
            self.tg_monitor_stop.set()
            return
        if self.tg_busy or self.tg_stream_active:
            return
        raw = self.txt_tg_links.get("1.0", "end")
        links = [line.strip() for line in raw.splitlines() if line.strip()]
        if not links:
            messagebox.showerror("错误", "请填写要监听的 Telegram 频道链接。")
            return
        try:
            client = self._tg_client()
            type_filter = tg.TYPE_FILTERS.get(self.var_tg_type.get())
            save_dir = self.var_tg_save.get().strip().strip('"')
            if not save_dir:
                raise ValueError("请选择 Telegram 文件保存目录。")
        except Exception as exc:  # noqa: BLE001
            messagebox.showerror("Telegram 监听", str(exc))
            return
        if not self._start_tg_stream():
            return

        self.history_requests = queue.Queue()
        self.history_button.configure(state="normal")
        self.tg_monitor_stop = threading.Event()
        self.tg_monitoring = True
        self.tg_busy = True
        self._queue_count()
        self.tg_paused = False
        self.btn_tg_pause.configure(state="normal", text="暂停下载")
        self.btn_tg_monitor.configure(text="停止监听")
        self.btn_tg_dl.configure(state="disabled")
        self.var_tg_prog_text.set("监听中，等待新文件...")
        self._log(f"[TG监听] 开始监听 {len(links)} 个频道。")

        def code_cb():
            self.q.put(("ask_code", "code"))
            return self._wait_answer()

        def pwd_cb():
            self.q.put(("ask_code", "password"))
            return self._wait_answer()

        def work():
            try:
                client.monitor(
                    links, save_dir, type_filter,
                    stop_event=self.tg_monitor_stop, requests=self.history_requests,
                    on_history=lambda rows: self.q.put(("tg_history", rows)),
                    code_callback=code_cb,
                    password_callback=pwd_cb,
                    file_callback=lambda path: self.q.put(("tg_file_ready", path)),
                )
            except Exception as exc:  # noqa: BLE001
                self.q.put(("tg_monitor_fail", str(exc)[:240]))
            finally:
                self.q.put(("tg_monitor_done", None))

        threading.Thread(target=work, daemon=True).start()

    def _tg_download(self, retry_paths=None, extra_entries=None):
        if self.tg_busy or self.tg_stream_active:
            return
        raw = self.txt_tg_links.get("1.0", "end")
        links = [Path(p) for p in retry_paths] if retry_paths else [ln.strip() for ln in raw.splitlines() if ln.strip()]
        if not links:
            messagebox.showerror("错误", "请填写至少一个 Telegram 链接。")
            return
        try:
            client = self._tg_client()
        except Exception as exc:  # noqa: BLE001
            messagebox.showerror("Telegram", str(exc))
            return
        save_dir = self.var_tg_save.get().strip().strip('"')
        if not save_dir:
            messagebox.showerror("错误", "请选择下载保存目录。")
            return
        try:
            typ = self.var_tg_type.get()
            type_filter = tg.TYPE_FILTERS.get(typ)
            limit = int(self.var_tg_limit.get().strip() or "0")
            if limit < 0:
                raise ValueError
        except Exception:  # noqa: BLE001
            messagebox.showerror("错误", "数量上限需为整数(0=不限)。")
            return

        auto_pack = bool(self.var_tg_auto_pack.get() or extra_entries)
        if auto_pack and not self._start_tg_stream((extra_entries or []) if retry_paths else None):
            return
        self.tg_busy = True
        self._queue_count()
        self.tg_paused = False
        self.btn_tg_pause.configure(state="normal", text="暂停下载")
        self.btn_tg_dl.configure(state="disabled", text="下载中...")
        self.tg_prog["value"] = 0
        self.var_tg_prog_text.set("准备中...")
        self._log(f"[TG] 开始下载 {len(links)} 个链接 -> {save_dir}")

        # 字节进度回调: 时间节流(约每 80ms 一次), 但 100% 完成那条必发。
        # telethon 在下载线程里高频回调, 直接入队会刷爆 UI 队列。
        import time as _time
        _last = [0.0]

        def dl_progress(received, total, fname, done_count):
            now = _time.monotonic()
            finished = bool(total) and received >= total
            if not finished and now - _last[0] < 0.08:
                return
            _last[0] = now
            self.q.put(("tg_progress", (received, total, fname, done_count)))

        def code_cb():
            self.q.put(("ask_code", "code"))
            return self._wait_answer()

        def pwd_cb():
            self.q.put(("ask_code", "password"))
            return self._wait_answer()

        def work():
            try:
                got = client.download(
                    links, save_dir, type_filter=None if retry_paths else type_filter, limit=limit,
                    code_callback=code_cb, password_callback=pwd_cb,
                    progress_callback=dl_progress,
                    file_callback=lambda path: self.q.put(("tg_file_ready", path)),
                )
                self.q.put(("tg_dl_done", got))
            except Exception as exc:  # noqa: BLE001
                self.q.put(("tg_dl_fail", str(exc)[:200]))

        threading.Thread(target=work, daemon=True).start()

    def _start_tg_stream(self, selected=None):
        """Start a pack worker that consumes completed Telegram files as they arrive."""
        if self.running:
            messagebox.showerror("Telegram", "当前已有打包任务运行，请完成后再开始 Telegram 自动处理。")
            return False
        if not self.sevenzip:
            messagebox.showerror("错误", "未找到 7z, 无法打包。")
            return False
        if not self.sevenzip_lz4:
            messagebox.showerror(
                "错误",
                "当前 7z 不支持 LZ4 编码器，无法打包外层 .7z.lz4。\n"
                "请使用随包的 7-Zip-Zstandard。",
            )
            return False
        try:
            drive = self._delivery()
        except ValueError as exc:
            messagebox.showerror("百度网盘", str(exc))
            return False
        local_entries = [e for e in dict.fromkeys(self.entries if selected is None else selected) if e not in self.pending and not self._waiting_for_download(Path(e))]
        if not messagebox.askyesno(
            "确认",
            "开始 Telegram 下载并边下载边处理？\n\n"
            f"本地队列：{len(local_entries)} 个任务\n"
            "普通文件下载完成后处理，编号包等待同组分卷。"
            "监听期间新添加的本地条目也会按当前设置自动处理。"
            + (f"\n自动上传到百度网盘 {drive.directory}，校验通过后才算成功。" if drive else "")
            + (f"\n创建永久分享并提交至 {drive.site.endpoint.netloc} 人工审核。" if drive and drive.site else "")
            + ("\n任务成功后会删除原件，包括同组分卷。" if self.var_delete.get() else ""),
        ):
            return False

        self.pack_queue = PackQueue(local_entries, streaming=True)
        self.tg_stream_active = True
        self.running = True
        self._mark_queued(local_entries)
        self.btn_run.configure(state="disabled", text="处理中...")
        self.var_status.set("处理中 (本地 + Telegram)...")
        stream_queue = self.pack_queue
        t = threading.Thread(
            target=self._worker,
            args=(
                stream_queue, self.var_pwd.get(), self.var_unzip_pwd.get(),
                self.var_ffmpeg.get().strip().strip('"'), self.sevenzip,
                self.var_strip.get(), self.var_delete.get(), self.var_avif.get(),
                int(self.var_avif_q.get()),
                {"快": AVIF_SPEED_FAST, "均衡": AVIF_SPEED_BALANCED,
                 "原画质": AVIF_SPEED_QUALITY}.get(self.var_avif_speed.get(), AVIF_SPEED_FAST),
                {"长边1080": 1080, "长边1200": 1200, "长边1600": 1600,
                 "长边2000": 2000, "原尺寸": 0}.get(self.var_avif_edge.get(), 1080),
                drive,
            ),
            daemon=True,
        )
        t.start()
        return True

    def _process_entry(self, entry, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                       delete, do_avif, avif_q, avif_speed, avif_edge, drive):
        def report(message):
            self._upload_progress(message, entry)
            if message.startswith(("正在", "上传待审")):
                self.q.put(("pack_state", (entry, message[:24])))

        try:
            self.q.put(("pack_state", (entry, "处理中")))
            process_one(entry, password, unzip_pwd, ffmpeg, sevenzip,
                        do_strip, delete, self._log,
                        do_avif=do_avif, avif_quality=avif_q,
                        avif_speed=avif_speed, avif_max_edge=avif_edge,
                        drive=drive, upload_progress=report)
            self.q.put(("packed", entry))
            return True
        except PendingUpload as exc:
            self.q.put(("delivery_failed", (entry, str(exc.output))))
            self._log(f"[百度网盘] {exc}")
            return False
        except Exception as exc:  # noqa: BLE001
            self.q.put(("pack_state", (entry, "处理失败")))
            self._log(f"[失败] {entry} -> {exc}")
            return False

    # ---- 日志 ----
    def _log(self, msg):
        self.q.put(("log", msg))

    def _drain_queue(self):
        try:
            for _ in range(150):  # 每轮限制事件数量，给窗口重绘和用户输入留出时间
                kind, payload = self.q.get_nowait()
                if kind in ("tg_monitor_done", "tg_dl_done", "tg_dl_fail"):
                    for entry, state in list(self.transfers.items()):
                        if state.startswith("下载中") or state.startswith("已暂停") or state == "等待下载":
                            self._transfer_state(entry, "下载中断")
                if kind == "log":
                    self.txt.configure(state="normal")
                    follow = self.txt.yview()[1] >= 0.999
                    self.txt.insert("end", payload + "\n")
                    if int(self.txt.index("end-1c").split(".")[0]) > 5500:
                        self.txt.delete("1.0", "501.0")
                    if follow:
                        self.txt.see("end")
                    self.txt.configure(state="disabled")
                elif kind == "status":
                    self.var_status.set(payload)
                elif kind == "drop":
                    self._add_paths(payload)
                elif kind == "ask_code":
                    self._ask_code_on_main(payload)
                elif kind == "tg_wait":
                    self.tg_wait_until = payload
                elif kind == "transfer":
                    self._transfer_state(*payload)
                elif kind == "pack_state":
                    entry, state = payload
                    self.pack_states[entry] = state
                    self._queue_count()
                    self._schedule_config_save()
                    if self.lst.exists(entry) and entry not in self.transfers:
                        self.lst.set(entry, "status", state)
                        self._style_row(entry, state)
                elif kind == "tg_progress":
                    received, total, fname, done_count = payload
                    short = (fname or "?")[-42:]
                    if total and total > 0:
                        pct = min(100.0, received * 100.0 / total)
                        self.tg_prog["value"] = pct
                        size = f"{_fmt_size(received)}/{_fmt_size(total)}  {pct:.0f}%"
                    else:
                        size = _fmt_size(received)
                    self.var_tg_prog_text.set(f"已下载 {done_count} 个 · {short} · {size}")
                elif kind == "upload_progress":
                    message, pct, entry = payload
                    self.var_upload_status.set(message)
                    if pct is not None:
                        self._show_upload_progress(pct)
                        if entry and self.lst.exists(entry):
                            self.pack_states[entry] = f"上传中 {pct:.0f}%"
                            self.lst.set(entry, "status", self.pack_states[entry])
                            self._style_row(entry, self.pack_states[entry])
                    elif message.startswith(("开始分片上传", "开始整包直传", "正在上传百度网盘")):
                        self._show_upload_progress(0)
                    elif message.startswith("补传成功") and "失败 0 个" in message:
                        self._show_upload_progress(100)
                    elif message.startswith(("上传完成", "已提交待审")) or "已提交待审" in message:
                        self._show_upload_progress(100)
                    elif message.startswith("补传失败") or (
                            message.startswith("补传成功") and "失败 0 个" not in message):
                        self.var_upload_pct.set("失败")
                elif kind == "baidu_idle":
                    self.baidu_busy = False
                elif kind == "delivery_done":
                    for entry, output in list(self.pending.items()):
                        if Path(output).resolve() == Path(payload):
                            self.retrying.discard(entry)
                            self.pending.pop(entry)
                            self.pack_states.pop(entry, None)
                            if entry in self.entries:
                                self.entries.remove(entry)
                    self._show_upload_progress(100)
                    self.var_status.set("重试完成")
                    self._sync_list()
                elif kind == "delivery_failed":
                    entry, output = payload
                    self.retrying.discard(entry)
                    self.dismissed.discard(output)
                    self.pending[entry] = output
                    self.pack_states[entry] = self._delivery_failure(output)
                    self.var_status.set(self.pack_states[entry] + "，可选中重试")
                    self.var_upload_pct.set("失败")
                    if entry not in self.entries:
                        self.entries.append(entry)
                    self._sync_list()
                elif kind == "packed":
                    self.retrying.discard(payload)
                    self.pending.pop(payload, None)
                    self.pack_states.pop(payload, None)
                    key = input_key(payload)
                    self.entries[:] = [item for item in self.entries if input_key(item) != key]
                    self._sync_list()
                elif kind == "tg_file_ready":
                    self._add_paths([payload], from_tg=True)
                    if self.tg_stream_active and self.pack_queue is not None:
                        self.pack_queue.put(payload)
                elif kind == "tg_login_ok":
                    self.tg_busy = False
                    self._queue_count()
                    self.btn_tg_login.configure(state="normal", text="登录")
                    self.var_tg_login.set(payload)
                    self.lbl_tg_login.configure(foreground="green")
                    self._log(f"[TG] {payload}")
                elif kind == "tg_login_fail":
                    self.tg_busy = False
                    self._queue_count()
                    self.btn_tg_login.configure(state="normal", text="登录")
                    self.var_tg_login.set("登录失败")
                    self.lbl_tg_login.configure(foreground="red")
                    self._log(f"[TG] 登录失败: {payload}")
                elif kind == "tg_dl_done":
                    self.tg_busy = False
                    self._queue_count()
                    self.tg_paused = False
                    self.tg_control = None
                    self.tg_active_client = None
                    self.btn_tg_pause.configure(state="disabled", text="暂停下载")
                    self.btn_tg_dl.configure(state="normal")
                    self.tg_prog["value"] = 100
                    self.var_tg_prog_text.set(f"下载完成 · 共 {len(payload or [])} 个文件")
                    files = payload or []
                    self._refresh_tg_dl_btn()
                    self._log(f"[TG] 下载完成，共 {len(files)} 个文件。")
                    if self.tg_stream_active and self.pack_queue is not None:
                        self.pack_queue.put(None)
                elif kind == "tg_dl_fail":
                    self.tg_busy = False
                    self._queue_count()
                    self.tg_paused = False
                    self.tg_control = None
                    self.tg_active_client = None
                    self.btn_tg_pause.configure(state="disabled", text="暂停下载")
                    self.btn_tg_dl.configure(state="normal")
                    self.tg_prog["value"] = 0
                    self.var_tg_prog_text.set("下载失败")
                    self._refresh_tg_dl_btn()
                    self._log(f"[TG] 下载失败: {payload}")
                    if self.tg_stream_active and self.pack_queue is not None:
                        self.pack_queue.put(None)
                    messagebox.showerror("Telegram 下载失败", payload)
                elif kind == "tg_monitor_fail":
                    self._log(f"[TG监听] 监听失败: {payload}")
                    messagebox.showerror("Telegram 监听失败", payload)
                elif kind == "tg_history":
                    self._show_history(payload)
                elif kind == "tg_monitor_done":
                    self.history_button.configure(state="disabled")
                    if self.history_window and self.history_window.winfo_exists():
                        self.history_window.destroy()
                    self.tg_monitoring = False
                    self.tg_busy = False
                    self._queue_count()
                    self.tg_paused = False
                    self.tg_control = None
                    self.tg_active_client = None
                    self.tg_monitor_stop = None
                    self.btn_tg_pause.configure(state="disabled", text="暂停下载")
                    self.btn_tg_monitor.configure(state="normal", text="开始监听新文件")
                    self.btn_tg_dl.configure(state="normal")
                    self.var_tg_prog_text.set("监听已停止")
                    self._refresh_tg_dl_btn()
                    if self.tg_stream_active and self.pack_queue is not None:
                        self.pack_queue.put(None)
                elif kind == "done":
                    self.running = False
                    self.tg_stream_active = False
                    self.pack_queue = None
                    self.btn_run.configure(text="打包全部就绪项")
                    self._queue_count()
        except queue.Empty:
            pass
        if self.tg_wait_until:
            remaining = self.tg_wait_until - time.time()
            if remaining > 0:
                self.var_tg_prog_text.set(f"Telegram 限流，剩余 {int(remaining) + 1} 秒")
            else:
                self.tg_wait_until = 0
                self.var_tg_prog_text.set("限流等待结束，恢复单文件下载" if self.tg_busy else "空闲")
        self.root.after(120 if self.q.empty() else 10, self._drain_queue)

    # ---- 运行 ----
    def _run_selected(self):
        self._run(self.lst.selection())

    def _run(self, selected=None):
        if self.running:
            return
        scope = set(selected) if selected is not None else None
        ready = []
        statuses = self._sync_list()
        candidates = self._pack_candidates()
        for entry in self.entries:
            if scope is not None and entry not in scope:
                continue
            if entry not in candidates:
                continue
            status = statuses[entry]
            if status in ("文件不存在", "分卷不完整") or status.endswith("失败"):
                self._log(f"[跳过] {status} · {entry}")
            elif self._waiting_for_download(Path(entry)):
                self._log(f"[跳过] 等待下载完成 · {entry}")
            else:
                ready.append(entry)
        if not ready:
            self.var_status.set("暂无就绪项，请检查状态或重试失败项")
            return
        self._start_pack(ready, clear_log=False)

    def _start_pack(self, entries, source="手动", clear_log=True):
        if self.running:
            if source != "手动":
                self._log(f"[{source}] 当前有任务处理中, 本次未启动。")
            return
        grouped = {}
        for entry in entries:
            grouped.setdefault(input_key(entry), entry)
        entries = list(grouped.values())
        if not entries:
            if source == "手动":
                messagebox.showerror("错误", "请先添加要处理的条目(可拖拽进来)。")
            return
        if any(self._waiting_for_download(Path(e)) for e in entries):
            messagebox.showerror("等待下载", "部分任务还在下载或等待分卷，请右键选择已就绪的任务。")
            return
        if not all(os.path.exists(e) for e in entries):
            messagebox.showerror("错误", "有条目已不存在, 请移除后重试。")
            return
        if not self.sevenzip:
            messagebox.showerror("错误", "未找到 7z, 无法打包。")
            return
        if not self.sevenzip_lz4:
            messagebox.showerror(
                "错误",
                "当前 7z 不支持 LZ4 编码器, 无法打包外层 .7z.lz4。\n\n"
                f"当前 7z: {self.sevenzip}\n"
                "请使用 7-Zip-Zstandard: Windows 随包 7z.exe; "
                "Linux 随包 tool/bin/7z/linux/7zz (或 p7zip-zstd)。\n"
                "系统自带的 p7zip / 官方 7zz 不含 LZ4 编码器。",
            )
            return

        ffmpeg = self.var_ffmpeg.get().strip().strip('"')
        do_strip = self.var_strip.get()
        delete = self.var_delete.get()
        do_avif = self.var_avif.get()
        avif_q = int(self.var_avif_q.get())
        speed_map = {"快": AVIF_SPEED_FAST, "均衡": AVIF_SPEED_BALANCED,
                     "原画质": AVIF_SPEED_QUALITY}
        avif_speed = speed_map.get(self.var_avif_speed.get(), AVIF_SPEED_FAST)
        edge_map = {"长边1080": 1080, "长边1200": 1200, "长边1600": 1600,
                    "长边2000": 2000, "原尺寸": 0}
        avif_edge = edge_map.get(self.var_avif_edge.get(), 1080)
        edge_label = self.var_avif_edge.get()
        try:
            drive = self._delivery()
        except ValueError as exc:
            messagebox.showerror("百度网盘", str(exc))
            return False
        prefix = f"[{source}] " if source != "手动" else ""
        msg = (f"{prefix}共 {len(entries)} 个条目, 每个各出一个 .7z.lz4。\n"
               "文件夹内图片会按目录原地重命名为 001、002 等。\n")
        if do_avif:
            msg += (f"同时生成 web 用 avif 副本到『名字_web/』"
                    f"(质量 {avif_q}, 速度 {self.var_avif_speed.get()}, {edge_label}), "
                    f"不进包。\n")
        if drive:
            msg += f"自动上传到百度网盘 {drive.directory}，校验通过后才算成功。\n"
        if drive and drive.site:
            msg += f"创建永久分享并提交至 {drive.site.endpoint.netloc} 人工审核。\n"
            msg += "完整上传并投稿成功后自动删除成品和 web 副本；未同时完成时保留。\n"
        elif drive:
            msg += "仅上传网盘（未开启自动投稿）：保留 web 副本和成品。\n"
        if delete:
            msg += "成功后删除原件，包括同组自动发现的所有分卷。失败时保留原件。\n"
        else:
            msg += "原件保留。\n"
        if do_strip and not ffmpeg:
            msg += "\n未找到 ffmpeg, 去备注会跳过。\n"
        msg += "\n确定继续吗？"
        if not messagebox.askyesno("确认", msg):
            return

        password = self.var_pwd.get()
        unzip_pwd = self.var_unzip_pwd.get()
        self.running = True
        self.tabs.select(self.queue_tab)
        self.btn_run.configure(state="disabled", text="处理中...")
        self.var_status.set(f"处理中 ({source})...")
        self.pack_queue = PackQueue(entries)
        self._mark_queued(entries)
        if clear_log:
            self.txt.configure(state="normal")
            self.txt.delete("1.0", "end")
            self.txt.configure(state="disabled")

        t = threading.Thread(
            target=self._worker,
            args=(self.pack_queue, password, unzip_pwd, ffmpeg,
                  self.sevenzip, do_strip, delete, do_avif, avif_q, avif_speed,
                  avif_edge, drive),
            daemon=True,
        )
        t.start()

    def _worker(self, tasks, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                delete, do_avif, avif_q, avif_speed, avif_edge, drive):
        ok = fail = 0
        try:
            while (entry := tasks.get()) is not None:
                self._log(f"\n===== [{ok + fail + 1}/{tasks.total}] {entry} =====")
                if self._process_entry(entry, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                                       delete, do_avif, avif_q, avif_speed, avif_edge, drive):
                    ok += 1
                else:
                    fail += 1
            status = f"完成: 成功 {ok}, 失败 {fail}"
            self.q.put(("status", status))
            self._log(f"=== 全部结束: 成功 {ok}, 失败 {fail} ===")
        finally:
            self.q.put(("done", None))


def main():
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == "__main__":
    main()
