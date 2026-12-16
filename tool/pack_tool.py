# -*- coding: utf-8 -*-
"""
图包打包小工具
==============

输入: 文件夹 / 压缩包(7z,zip,rar,tar...) / 散文件 —— 可多选、可拖进窗口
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
  - 7z: 优先项目自带的 7-Zip-Zstandard, 也支持手动指定
  - ffmpeg: 自动探测 PATH / 项目 tool/bin / 常见安装位置, 也支持手动指定;
            找不到则跳过去备注, 其余照常。
"""

import os
import re
import queue
import shutil
import tempfile
import subprocess
import threading
from pathlib import Path

import tkinter as tk
from tkinter import ttk, filedialog, messagebox

APP_TITLE = "图包打包工具  -  拖拽/多选 / 解压 / 001重命名 / 去备注 / avif副本 / 双层7z+LZ4"

ROOT = Path(__file__).resolve().parent.parent
TOOL_DIR = Path(__file__).resolve().parent

IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp",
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
    if any(name.endswith(ext) for ext in ARCHIVE_EXTS):
        return True
    stem = name
    while "." in stem:
        stem = stem.rsplit(".", 1)[0]
        if stem.endswith(tuple(ARCHIVE_EXTS)):
            return True
    return False


def find_sevenzip():
    candidates = [
        TOOL_DIR / "bin" / "7z" / "windows" / "7-Zip-Zstandard" / "7z.exe",
        TOOL_DIR / "bin" / "7z" / "7-Zip-Zstandard" / "7z.exe",
        ROOT / "tool" / "bin" / "7z" / "windows" / "7-Zip-Zstandard" / "7z.exe",
    ]
    for p in candidates:
        if p.is_file():
            return str(p)
    return shutil.which("7z") or shutil.which("7za") or shutil.which("7zz") or ""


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
        if p.name.lower() in EXCLUDE_NAMES:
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


def web_dir_for(entry):
    """条目同级的 web 目录: 文件夹用『名字_web』, 文件用『文件名(去扩展名)_web』。"""
    entry = Path(entry)
    base = entry.name if entry.is_dir() else entry.stem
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
    from concurrent.futures import ThreadPoolExecutor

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
    return web_dir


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

        cmd_inner = [sevenzip, "a", "-t7z", str(inner), "."]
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


def prepare_workspace(entry, sevenzip, unzip_pwd, log):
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
        tmp = tempfile.TemporaryDirectory(prefix="packtool_unzip_")
        dest = Path(tmp.name)
        log(f"[压缩包] {entry.name} -> 解压到临时目录 ...")
        cmd = [sevenzip, "x", str(entry), "-o" + str(dest), "-y", "-bso0", "-bsp0"]
        if unzip_pwd:
            cmd.append("-p" + unzip_pwd)
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              encoding="utf-8", errors="replace")
        if proc.returncode != 0:
            tmp.cleanup()
            raise RuntimeError("解压失败(密码错误或文件损坏?): " +
                               (proc.stdout or proc.stderr or "")[-500:])
        # 保持原目录结构: 整个解压目录作为工作区, 递归处理其中每个子目录
        log("解压完成, 保持原目录结构。")
        out = entry.parent / f"{entry.stem}.7z.lz4"
        return dest, out, tmp, "archive"

    if entry.is_file():
        tmp = tempfile.TemporaryDirectory(prefix="packtool_file_")
        dest = Path(tmp.name)
        log(f"[散文件] {entry.name}")
        shutil.copy2(entry, dest / entry.name)
        out = entry.parent / f"{entry.stem}.7z.lz4"
        return dest, out, tmp, "file"

    raise RuntimeError(f"无效条目: {entry}")


def process_one(entry, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                delete_original, log, do_avif=False, avif_quality=60,
                avif_speed=None, avif_max_edge=0):
    """
    处理单个条目, 返回产物路径。失败时抛异常, 不删原件。

    保持原目录结构: 递归进入每个含图片的目录, 只处理图片(自然排序+001重命名+
    去备注+avif副本); 视频等非图片不重命名、不转码, 原样留在目录里随包一起打包。
    avif 副本按相对目录结构镜像到『名字_web/』下。
    """
    web_dir = web_dir_for(entry) if do_avif else None
    work, out, tmp, kind = prepare_workspace(entry, sevenzip, unzip_pwd, log)
    all_mapping = []
    try:
        dirs = iter_image_dirs(work)
        if not dirs:
            raise RuntimeError("没有找到可处理的图片文件。")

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
                strip_image_comments(renamed, ffmpeg, log)
            if do_avif:
                sub_web = web_dir / rel if str(rel) != "." else web_dir
                make_web_avif(renamed, sub_web, avif_quality, ffmpeg, log,
                              speed=avif_speed, max_edge=avif_max_edge)

        log(f"图片合计 {total_img} 张, 分布于 {len(dirs)} 个目录。")

        if do_strip is False:
            log("[跳过] 未勾选去备注。")
        if do_avif is False:
            log("[跳过] 未勾选生成 web avif 副本。")

        pack_two_layers(work, password, sevenzip, out, log)
    except Exception:
        if all_mapping:
            log("[错误] 流程中断, 回滚文件名 ...")
            rollback_rename(all_mapping, log)
        raise
    finally:
        if tmp is not None:
            tmp.cleanup()

    if delete_original:
        target = Path(entry)
        try:
            if target.is_dir():
                shutil.rmtree(target)
            else:
                target.unlink()
            log(f"已删除原件: {target}")
        except Exception as exc:  # noqa: BLE001
            log(f"[警告] 原件删除失败: {target} - {exc}")
    return out


# ---------------------------------------------------------------------------
# GUI
# ---------------------------------------------------------------------------

class App:
    def __init__(self, root):
        self.root = root
        root.title(APP_TITLE)
        root.geometry("800x620")
        root.minsize(720, 520)

        self.q = queue.Queue()
        self.running = False
        self.entries = []
        self.sevenzip = find_sevenzip()
        self.ffmpeg = find_ffmpeg()

        self._build_ui()
        self._drop_ok = enable_file_drop(root, self._on_drop)
        if not self._drop_ok:
            self._log("[提示] 拖拽不可用, 请用“添加”按钮选择文件/文件夹。")
        self.root.after(120, self._drain_queue)

    def _build_ui(self):
        pad = {"padx": 8, "pady": 5}

        main = ttk.Frame(self.root)
        main.pack(fill="both", expand=True, padx=10, pady=10)

        # ---- 条目列表 ----
        f_in = ttk.LabelFrame(main, text="1. 待处理条目 (文件夹 / 压缩包 / 散文件, 可拖进窗口, 可多选)")
        f_in.pack(fill="both", expand=True, **pad)
        self.lst = tk.Listbox(f_in, height=6, selectmode="extended",
                              activestyle="dotbox")
        self.lst.pack(side="left", fill="both", expand=True, padx=(8, 4), pady=8)
        sb = ttk.Scrollbar(f_in, command=self.lst.yview)
        sb.pack(side="left", fill="y", pady=8)
        self.lst.configure(yscrollcommand=sb.set)

        btns = ttk.Frame(f_in)
        btns.pack(side="right", fill="y", padx=(4, 8), pady=8)
        ttk.Button(btns, text="添加文件", command=self._add_files, width=12).pack(pady=2)
        ttk.Button(btns, text="添加文件夹", command=self._add_folder, width=12).pack(pady=2)
        ttk.Button(btns, text="移除选中", command=self._remove_selected, width=12).pack(pady=2)
        ttk.Button(btns, text="清空", command=self._clear_entries, width=12).pack(pady=2)

        # ---- 密码 ----
        f_pwd = ttk.LabelFrame(main, text="2. 内层 7z 密码 (留空则不加密)")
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
        f_opt = ttk.LabelFrame(main, text="3. 选项")
        f_opt.pack(fill="x", **pad)
        self.var_strip = tk.BooleanVar(value=True)
        ttk.Checkbutton(f_opt, text="去除图片备注/注释 (保留其它 exif)",
                        variable=self.var_strip).pack(anchor="w", padx=8, pady=3)
        self.var_delete = tk.BooleanVar(value=True)
        ttk.Checkbutton(f_opt, text="打包成功后删除原件 (文件夹 / 压缩包 / 散文件)",
                        variable=self.var_delete).pack(anchor="w", padx=8, pady=3)

        avif_row = ttk.Frame(f_opt)
        avif_row.pack(fill="x", padx=8, pady=3)
        self.var_avif = tk.BooleanVar(value=True)
        ttk.Checkbutton(avif_row, text="生成 web 用 avif 副本 (只转图片, 放『名字_web/』文件夹)",
                        variable=self.var_avif).pack(side="left")
        ttk.Label(avif_row, text="质量:").pack(side="left", padx=(10, 2))
        self.var_avif_q = tk.StringVar(value="60")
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
        f_7z = ttk.Frame(main)
        f_7z.pack(fill="x", **pad)
        self.lbl_7z = ttk.Label(
            f_7z,
            text=("7z: " + self.sevenzip) if self.sevenzip else "7z: 未找到! 请安装 7-Zip-Zstandard",
            foreground=("green" if self.sevenzip else "red"),
        )
        self.lbl_7z.pack(anchor="w")
        f_run = ttk.Frame(main)
        f_run.pack(fill="x", **pad)
        self.btn_run = ttk.Button(f_run, text="开始打包", command=self._run)
        self.btn_run.pack(side="left", ipadx=10, ipady=4)
        self.var_status = tk.StringVar(value="就绪")
        ttk.Label(f_run, textvariable=self.var_status).pack(side="left", padx=10)

        # ---- 日志 ----
        f_log = ttk.LabelFrame(main, text="日志")
        f_log.pack(fill="both", expand=True, **pad)
        self.txt = tk.Text(f_log, height=10, wrap="word", state="disabled")
        self.txt.pack(side="left", fill="both", expand=True, padx=(6, 0), pady=6)
        scroll = ttk.Scrollbar(f_log, command=self.txt.yview)
        scroll.pack(side="right", fill="y", pady=6)
        self.txt.configure(yscrollcommand=scroll.set)

        ttk.Label(main, text="说明: 每个条目各出一个 .7z.lz4, 放在该条目同级目录; 失败不删原件。",
                  foreground="#666").pack(anchor="w", padx=8)

        if not self.ffmpeg:
            self._log("[提示] 未找到 ffmpeg, 去备注步骤会跳过。需要时请手动指定 ffmpeg.exe。")

    # ---- 条目管理 ----
    def _sync_list(self):
        self.lst.delete(0, "end")
        for e in self.entries:
            self.lst.insert("end", e)

    def _add_paths(self, paths):
        added = 0
        for raw in paths:
            p = str(raw).strip().strip('"')
            if not p:
                continue
            p = os.path.normpath(p)
            if p not in self.entries and os.path.exists(p):
                self.entries.append(p)
                added += 1
        if added:
            self._sync_list()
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

    def _remove_selected(self):
        for i in reversed(self.lst.curselection()):
            del self.entries[i]
        self._sync_list()

    def _clear_entries(self):
        self.entries.clear()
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

    # ---- 日志 ----
    def _log(self, msg):
        self.q.put(("log", msg))

    def _drain_queue(self):
        try:
            while True:
                kind, payload = self.q.get_nowait()
                if kind == "log":
                    self.txt.configure(state="normal")
                    self.txt.insert("end", payload + "\n")
                    self.txt.see("end")
                    self.txt.configure(state="disabled")
                elif kind == "status":
                    self.var_status.set(payload)
                elif kind == "drop":
                    self._add_paths(payload)
                elif kind == "done":
                    self.running = False
                    self.btn_run.configure(state="normal", text="开始打包")
        except queue.Empty:
            pass
        self.root.after(120, self._drain_queue)

    # ---- 运行 ----
    def _run(self):
        if self.running:
            return
        if not self.entries:
            messagebox.showerror("错误", "请先添加要处理的条目(可拖拽进来)。")
            return
        if not all(os.path.exists(e) for e in self.entries):
            messagebox.showerror("错误", "有条目已不存在, 请移除后重试。")
            return
        if not self.sevenzip:
            messagebox.showerror("错误", "未找到 7z.exe, 无法打包。")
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
        msg = (f"共 {len(self.entries)} 个条目, 每个各出一个 .7z.lz4。\n"
               "文件夹内文件会被原地重命名为 001/002/... (打包后该文件夹被删除)。\n")
        if do_avif:
            msg += (f"同时生成 web 用 avif 副本到『名字_web/』"
                    f"(质量 {avif_q}, 速度 {self.var_avif_speed.get()}, {edge_label}), "
                    f"不进包、不会被删。\n")
        if delete:
            msg += "成功后删除全部原件(文件夹/压缩包/散文件); 失败则保留。\n"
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
        self.btn_run.configure(state="disabled", text="处理中...")
        self.var_status.set("处理中...")
        self.txt.configure(state="normal")
        self.txt.delete("1.0", "end")
        self.txt.configure(state="disabled")

        t = threading.Thread(
            target=self._worker,
            args=(list(self.entries), password, unzip_pwd, ffmpeg,
                  self.sevenzip, do_strip, delete, do_avif, avif_q, avif_speed,
                  avif_edge),
            daemon=True,
        )
        t.start()

    def _worker(self, entries, password, unzip_pwd, ffmpeg, sevenzip, do_strip,
                delete, do_avif, avif_q, avif_speed, avif_edge):
        ok = fail = 0
        try:
            for idx, entry in enumerate(entries, 1):
                self._log(f"\n===== [{idx}/{len(entries)}] {entry} =====")
                try:
                    process_one(entry, password, unzip_pwd, ffmpeg, sevenzip,
                                do_strip, delete, self._log,
                                do_avif=do_avif, avif_quality=avif_q,
                                avif_speed=avif_speed, avif_max_edge=avif_edge)
                    ok += 1
                except Exception as exc:  # noqa: BLE001
                    fail += 1
                    self._log(f"[失败] {entry} -> {exc}")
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
