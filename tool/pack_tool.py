# -*- coding: utf-8 -*-
"""
图包打包小工具
==============

流程:
  1. 对目标文件夹里的文件做「自然排序」(img2 排在 img10 前面)
  2. 原地重命名为 001, 002, 003 ... (保留原扩展名)
  3. 用 ffmpeg 只清除图片的「备注/注释」类元数据 (comment / description)
     —— 保留拍摄参数等其它 exif
  4. 打包两层:
       内层  = 7z 容器 (可设置密码, -mhe=on 连文件名一起加密)
       外层  = 7z 容器 + LZ4 算法 (-m0=lz4), 产物扩展名 .7z.lz4
  5. 只保留最终的 .7z.lz4, 中间的内层 7z 放在临时目录并自动清理

依赖:
  - 7z: 优先使用项目自带的 7-Zip-Zstandard, 也支持手动指定
  - ffmpeg: 自动探测 PATH / 项目 tool/bin / 常见安装位置, 也支持手动指定
    若找不到 ffmpeg, 会跳过第 3 步并在日志里提示 (其余步骤照常)
"""

import os
import re
import sys
import queue
import shutil
import tempfile
import subprocess
import threading
from pathlib import Path

import tkinter as tk
from tkinter import ttk, filedialog, messagebox

APP_TITLE = "图包打包工具  -  自然排序 / 001重命名 / 去备注 / 双层7z+LZ4"

# 项目根目录 (本脚本在 <root>/tool/pack_tool.py)
ROOT = Path(__file__).resolve().parent.parent
TOOL_DIR = Path(__file__).resolve().parent

# 图片扩展名 (去备注只针对这些)
IMAGE_EXTS = {
    ".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp",
    ".tif", ".tiff", ".heic", ".heif", ".avif",
}

# 重命名时排除的文件 (临时文件 / 系统文件)
EXCLUDE_NAMES = {"desktop.ini", "thumbs.db"}


# ---------------------------------------------------------------------------
# 工具函数
# ---------------------------------------------------------------------------

def natural_key(name):
    """自然排序 key: 把数字当数值比较, img2 < img10。"""
    return [int(t) if t.isdigit() else t.lower()
            for t in re.split(r"(\d+)", name)]


def find_sevenzip():
    """探测 7z.exe 路径。"""
    candidates = [
        TOOL_DIR / "bin" / "7z" / "windows" / "7-Zip-Zstandard" / "7z.exe",
        TOOL_DIR / "bin" / "7z" / "7-Zip-Zstandard" / "7z.exe",
        ROOT / "tool" / "bin" / "7z" / "windows" / "7-Zip-Zstandard" / "7z.exe",
    ]
    for p in candidates:
        if p.is_file():
            return str(p)
    found = shutil.which("7z") or shutil.which("7za") or shutil.which("7zz")
    return found or ""


def find_ffmpeg():
    """探测 ffmpeg.exe 路径。"""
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
        if p.name.startswith("."):
            continue
        if p.name.lower() in EXCLUDE_NAMES:
            continue
        if p.name.startswith("__pack_tmp__"):
            continue
        result.append(p)
    return sorted(result, key=lambda p: natural_key(p.name))


# ---------------------------------------------------------------------------
# 核心步骤
# ---------------------------------------------------------------------------

def rename_files(folder, files, log):
    """
    两阶段原地重命名, 避免目标名已存在时冲突。
    返回 [(原路径, 新路径), ...] 供失败回滚。
    """
    width = max(3, len(str(len(files))))
    mapping = []

    # 阶段 1: 全部改成临时名, 腾出 001 / 002 这些名字
    tmp_list = []
    for i, src in enumerate(files, 1):
        tmp = folder / f"__pack_tmp__{i:06d}{src.suffix}"
        src.rename(tmp)
        tmp_list.append((tmp, src.suffix, src))

    # 阶段 2: 临时名 -> 目标名
    for i, (tmp, suffix, original) in enumerate(tmp_list, 1):
        target = folder / f"{i:0{width}d}{suffix}"
        tmp.rename(target)
        mapping.append((original, target))
        log(f"重命名: {original.name}  ->  {target.name}")

    return mapping


def rollback_rename(mapping, log):
    """打包失败时把文件名改回原样。"""
    for original, target in reversed(mapping):
        try:
            if target.exists():
                # 先挪到临时名, 避免和别的原文件名冲突
                stage = target.with_name("__pack_rollback__" + target.name)
                target.rename(stage)
                stage.rename(original)
        except Exception as exc:  # noqa: BLE001
            log(f"[警告] 回滚 {target.name} 失败: {exc}")
    log("已尝试回滚文件名。")


def strip_image_comments(files, ffmpeg, log):
    """
    用 ffmpeg 只清除图片的备注/注释字段 (comment / description)。
    保留其它 exif (拍摄参数等)。无 ffmpeg 时跳过。
    """
    if not ffmpeg:
        log("[跳过] 未找到 ffmpeg, 不处理图片备注。")
        return 0, 0

    images = [p for p in files if p.suffix.lower() in IMAGE_EXTS]
    if not images:
        log("[跳过] 没有图片文件, 无需去备注。")
        return 0, 0

    done = 0
    failed = 0
    for p in images:
        tmp = p.with_name("__pack_tmp_meta__" + p.name)
        # -c copy 不重新编码, 只改容器层元数据; 只清备注/注释字段
        cmd = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
            "-i", str(p),
            "-map", "0", "-c", "copy",
            "-map_metadata", "0",
            "-metadata", "comment=",
            "-metadata", "description=",
            "-metadata", "ImageDescription=",
            str(tmp),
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
                log(f"[警告] 去备注失败: {p.name} - "
                    f"{(proc.stderr or '').strip()[:200]}")
        except Exception as exc:  # noqa: BLE001
            if tmp.exists():
                tmp.unlink()
            failed += 1
            log(f"[警告] 去备注异常: {p.name} - {exc}")

    log(f"去备注完成: 成功 {done} 张, 失败 {failed} 张。")
    return done, failed


def pack_two_layers(folder, password, sevenzip, out_path, log):
    """
    内层 7z (可选密码) -> 外层 7z + LZ4 -> 只留 .7z.lz4
    """
    with tempfile.TemporaryDirectory(prefix="packtool_") as td:
        inner = Path(td) / "inner.7z"
        outer_tmp = Path(td) / "outer.7z.lz4"

        # ---- 内层: 7z 容器 (打包文件夹内容, 不含文件夹本身) ----
        cmd_inner = [sevenzip, "a", "-t7z", str(inner), "."]
        if password:
            cmd_inner += ["-p" + password, "-mhe=on"]
        log("打包内层 7z" + (" (已加密)" if password else "") + " ...")
        proc = subprocess.run(
            cmd_inner, cwd=str(folder), capture_output=True, text=True,
            encoding="utf-8", errors="replace",
        )
        if proc.returncode != 0 or not inner.exists():
            raise RuntimeError(
                "内层 7z 打包失败: " + (proc.stdout or proc.stderr or "")[-500:]
            )
        log(f"内层完成: {inner.stat().st_size / 1024 / 1024:.2f} MB")

        # ---- 外层: 7z + LZ4 算法 ----
        cmd_outer = [
            sevenzip, "a", "-t7z", "-m0=lz4", "-mx=9",
            str(outer_tmp), str(inner),
        ]
        log("打包外层 LZ4 ...")
        proc = subprocess.run(
            cmd_outer, capture_output=True, text=True,
            encoding="utf-8", errors="replace",
        )
        if proc.returncode != 0 or not outer_tmp.exists():
            raise RuntimeError(
                "外层 LZ4 打包失败: " + (proc.stdout or proc.stderr or "")[-500:]
            )

        # ---- 落到目标位置 ----
        out_path.parent.mkdir(parents=True, exist_ok=True)
        if out_path.exists():
            out_path.unlink()
        shutil.move(str(outer_tmp), str(out_path))
        log(f"打包完成: {out_path}")
        log(f"最终大小: {out_path.stat().st_size / 1024 / 1024:.2f} MB")
    return out_path


def run_pipeline(folder, password, ffmpeg, sevenzip, do_strip, log):
    """完整流程。"""
    files = list_target_files(folder)
    if not files:
        raise RuntimeError("文件夹里没有可处理的文件。")

    log(f"共发现 {len(files)} 个文件, 已按自然排序。")
    mapping = rename_files(folder, files, log)

    try:
        if do_strip:
            renamed = [target for _, target in mapping]
            strip_image_comments(renamed, ffmpeg, log)
        else:
            log("[跳过] 用户未勾选去备注。")

        folder_name = folder.name if folder.name else folder.parent.name
        out_path = folder.parent / f"{folder_name}.7z.lz4"
        pack_two_layers(folder, password, sevenzip, out_path, log)
        log("=== 全部完成 ===")
    except Exception:
        log("[错误] 流程中断, 正在回滚文件名 ...")
        rollback_rename(mapping, log)
        raise


# ---------------------------------------------------------------------------
# GUI
# ---------------------------------------------------------------------------

class App:
    def __init__(self, root):
        self.root = root
        root.title(APP_TITLE)
        root.geometry("760x560")
        root.minsize(680, 480)

        self.q = queue.Queue()
        self.running = False
        self.sevenzip = find_sevenzip()
        self.ffmpeg = find_ffmpeg()

        self._build_ui()
        self.root.after(120, self._drain_queue)

    def _build_ui(self):
        pad = {"padx": 8, "pady": 5}

        main = ttk.Frame(self.root)
        main.pack(fill="both", expand=True, padx=10, pady=10)

        # ---- 文件夹 ----
        f_folder = ttk.LabelFrame(main, text="1. 选择文件夹")
        f_folder.pack(fill="x", **pad)
        self.var_folder = tk.StringVar()
        ttk.Entry(f_folder, textvariable=self.var_folder).pack(
            side="left", fill="x", expand=True, padx=(8, 4), pady=8)
        ttk.Button(f_folder, text="浏览...", command=self._pick_folder).pack(
            side="right", padx=(4, 8), pady=8)

        # ---- 密码 ----
        f_pwd = ttk.LabelFrame(main, text="2. 内层 7z 密码 (留空则不加密)")
        f_pwd.pack(fill="x", **pad)
        self.var_pwd = tk.StringVar()
        self.entry_pwd = ttk.Entry(f_pwd, textvariable=self.var_pwd, show="*")
        self.entry_pwd.pack(side="left", fill="x", expand=True, padx=(8, 4), pady=8)
        self.var_show_pwd = tk.BooleanVar()
        ttk.Checkbutton(f_pwd, text="显示", variable=self.var_show_pwd,
                        command=self._toggle_pwd).pack(side="right", padx=(4, 8))

        # ---- 选项 ----
        f_opt = ttk.LabelFrame(main, text="3. 选项")
        f_opt.pack(fill="x", **pad)
        self.var_strip = tk.BooleanVar(value=True)
        ttk.Checkbutton(f_opt, text="去除图片备注/注释 (保留其它 exif)",
                        variable=self.var_strip).pack(anchor="w", padx=8, pady=4)
        self.var_ffmpeg = tk.StringVar(value=self.ffmpeg)
        row = ttk.Frame(f_opt)
        row.pack(fill="x", padx=8, pady=4)
        ttk.Label(row, text="ffmpeg 路径:").pack(side="left")
        ttk.Entry(row, textvariable=self.var_ffmpeg).pack(
            side="left", fill="x", expand=True, padx=4)
        ttk.Button(row, text="浏览...", command=self._pick_ffmpeg).pack(side="right")

        # ---- 7z 状态 ----
        f_7z = ttk.Frame(main)
        f_7z.pack(fill="x", **pad)
        self.lbl_7z = ttk.Label(
            f_7z,
            text=("7z: " + self.sevenzip) if self.sevenzip else "7z: 未找到! 请安装 7-Zip-Zstandard",
            foreground=("green" if self.sevenzip else "red"),
        )
        self.lbl_7z.pack(anchor="w")

        # ---- 运行 ----
        f_run = ttk.Frame(main)
        f_run.pack(fill="x", **pad)
        self.btn_run = ttk.Button(f_run, text="开始打包", command=self._run)
        self.btn_run.pack(side="left", ipadx=10, ipady=4)
        self.var_status = tk.StringVar(value="就绪")
        ttk.Label(f_run, textvariable=self.var_status).pack(side="left", padx=10)

        # ---- 日志 ----
        f_log = ttk.LabelFrame(main, text="日志")
        f_log.pack(fill="both", expand=True, **pad)
        self.txt = tk.Text(f_log, height=12, wrap="word", state="disabled")
        self.txt.pack(side="left", fill="both", expand=True, padx=(6, 0), pady=6)
        scroll = ttk.Scrollbar(f_log, command=self.txt.yview)
        scroll.pack(side="right", fill="y", pady=6)
        self.txt.configure(yscrollcommand=scroll.set)

        # 提示
        tip = ("说明: 文件会在原文件夹内被直接重命名为 001/002/... (不可逆);\n"
               "产物 .7z.lz4 生成在原文件夹的同级目录。")
        ttk.Label(main, text=tip, foreground="#666").pack(anchor="w", padx=8)

        if not self.ffmpeg:
            self._log("[提示] 未找到 ffmpeg, 去备注步骤会被跳过。"
                      "如需该功能, 请在上面手动指定 ffmpeg.exe 路径。")

    # ---- UI 回调 ----
    def _toggle_pwd(self):
        self.entry_pwd.configure(show="" if self.var_show_pwd.get() else "*")

    def _pick_folder(self):
        d = filedialog.askdirectory(title="选择要打包的文件夹")
        if d:
            self.var_folder.set(d)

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
        folder = Path(self.var_folder.get().strip().strip('"'))
        if not folder.is_dir():
            messagebox.showerror("错误", "请先选择一个有效的文件夹。")
            return
        if not self.sevenzip:
            messagebox.showerror("错误", "未找到 7z.exe, 无法打包。")
            return
        if not messagebox.askyesno(
            "确认",
            "将直接重命名原文件夹里的文件为 001/002/... (不可逆),\n"
            "并在同级目录生成 .7z.lz4。\n\n确定继续吗？",
        ):
            return

        password = self.var_pwd.get()
        ffmpeg = self.var_ffmpeg.get().strip().strip('"')
        do_strip = self.var_strip.get()
        if do_strip and not ffmpeg:
            if not messagebox.askyesno(
                "提示",
                "未找到 ffmpeg, 去备注步骤会跳过。\n是否仍然继续打包？",
            ):
                return

        self.running = True
        self.btn_run.configure(state="disabled", text="处理中...")
        self.var_status.set("处理中...")
        self.txt.configure(state="normal")
        self.txt.delete("1.0", "end")
        self.txt.configure(state="disabled")

        t = threading.Thread(
            target=self._worker,
            args=(folder, password, ffmpeg, self.sevenzip, do_strip),
            daemon=True,
        )
        t.start()

    def _worker(self, folder, password, ffmpeg, sevenzip, do_strip):
        try:
            run_pipeline(folder, password, ffmpeg, sevenzip, do_strip, self._log)
            self.q.put(("status", "完成"))
        except Exception as exc:  # noqa: BLE001
            self._log(f"[失败] {exc}")
            self.q.put(("status", "失败"))
            self.root.after(0, lambda: messagebox.showerror("打包失败", str(exc)))
        finally:
            self.q.put(("done", None))


def main():
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == "__main__":
    main()
