"""图站下载链接弹窗。

下载链接由 Cloudflare Turnstile 通过后的前端请求拿到，工具不自动过验证：
这里提示用户用系统浏览器打开下载页，过验证、点 TeraBox/PikPak 按钮，
把地址栏里的链接粘贴回来。
"""

from __future__ import annotations

import webbrowser

import customtkinter as ctk

from ...core.process import CancelToken
from ...pipeline.galleryepic import extract_link, is_galleryepic_url
from ..theme import METRICS, mono_font, ui_font


def prompt_download_link(
    master,
    *,
    palette,
    gallery_id: int,
    download_url: str,
    cancel: CancelToken | None = None,
) -> str:
    """在 Tk 主线程里弹出输入框，返回用户粘贴的链接；取消/关闭返回空串。"""
    win = ctk.CTkToplevel(master)
    win.title("图站下载链接")
    win.configure(fg_color=palette.surface)
    win.geometry("640x270")
    try:
        win.attributes("-topmost", True)
    except Exception:  # noqa: BLE001 - 个别窗口管理器不支持
        pass

    result = {"link": ""}

    def read_clipboard() -> str:
        try:
            return str(master.clipboard_get() or "")
        except Exception:  # noqa: BLE001 - 剪贴板为空或不是文本
            return ""

    def confirm(_event=None) -> None:
        link = extract_link(entry.get())
        if is_galleryepic_url(link):
            status.configure(
                text="这是图站页面地址；请复制点击 TeraBox / PikPak 后打开的那个链接",
                text_color=palette.error,
            )
            return
        if not link:
            status.configure(
                text="没识别到链接，请粘贴完整的 TeraBox / PikPak 地址",
                text_color=palette.error,
            )
            return
        result["link"] = link
        win.destroy()

    def skip(_event=None) -> None:
        result["link"] = ""
        win.destroy()

    def reopen() -> None:
        try:
            webbrowser.open(download_url, new=2)
        except Exception:  # noqa: BLE001
            status.configure(text="未能打开浏览器，请手动复制上面的下载页地址", text_color=palette.warn)

    def paste() -> None:
        text = read_clipboard()
        if not text:
            status.configure(text="剪贴板里没有文本", text_color=palette.warn)
            return
        entry.delete(0, "end")
        entry.insert(0, text.strip())
        if extract_link(text):
            status.configure(text="已读取剪贴板，点「确定」继续", text_color=palette.success)
        else:
            status.configure(
                text="剪贴板内容里没识别到链接，请确认复制的是地址栏链接",
                text_color=palette.error,
            )

    head = ctk.CTkFrame(win, fg_color="transparent")
    head.pack(fill="x", padx=20, pady=(18, 0))
    ctk.CTkLabel(
        head,
        text=f"作品 #{gallery_id} 的下载链接",
        font=ui_font(15, "bold"),
        text_color=palette.text,
        anchor="w",
    ).pack(side="left")

    ctk.CTkLabel(
        win,
        text="浏览器里完成人机验证 → 点击 TeraBox / PikPak 按钮 → 复制打开后的链接：",
        font=ui_font(12),
        text_color=palette.text_muted,
        anchor="w",
        justify="left",
        wraplength=600,
    ).pack(fill="x", padx=20, pady=(6, 0))

    ctk.CTkLabel(
        win,
        text=download_url,
        font=mono_font(10),
        text_color=palette.text_dim,
        anchor="w",
        justify="left",
        wraplength=600,
    ).pack(fill="x", padx=20, pady=(4, 0))

    entry = ctk.CTkEntry(
        win,
        height=36,
        corner_radius=METRICS.radius_sm,
        fg_color=palette.surface_alt,
        border_color=palette.border,
        text_color=palette.text,
        font=ui_font(12),
    )
    entry.pack(fill="x", padx=20, pady=(10, 0))

    # 如果剪贴板里已经是网盘链接，直接预填
    prefilled = read_clipboard()
    if extract_link(prefilled):
        entry.insert(0, prefilled.strip())

    status = ctk.CTkLabel(
        win,
        text="",
        font=ui_font(11),
        text_color=palette.text_dim,
        anchor="w",
    )
    status.pack(fill="x", padx=20, pady=(6, 0))

    actions = ctk.CTkFrame(win, fg_color="transparent")
    actions.pack(fill="x", padx=20, pady=(8, 16))

    ctk.CTkButton(
        actions,
        text="重新打开下载页",
        width=112,
        height=32,
        corner_radius=METRICS.radius_sm,
        fg_color=palette.surface_alt,
        hover_color=palette.hover,
        text_color=palette.text,
        font=ui_font(11),
        command=reopen,
    ).pack(side="left")

    ctk.CTkButton(
        actions,
        text="粘贴剪贴板",
        width=96,
        height=32,
        corner_radius=METRICS.radius_sm,
        fg_color=palette.surface_alt,
        hover_color=palette.hover,
        text_color=palette.text,
        font=ui_font(11),
        command=paste,
    ).pack(side="left", padx=(8, 0))

    ctk.CTkButton(
        actions,
        text="跳过",
        width=72,
        height=32,
        corner_radius=METRICS.radius_sm,
        fg_color=palette.surface_alt,
        hover_color=palette.hover,
        text_color=palette.text_muted,
        font=ui_font(11),
        command=skip,
    ).pack(side="right")

    ctk.CTkButton(
        actions,
        text="确定",
        width=76,
        height=32,
        corner_radius=METRICS.radius_sm,
        fg_color=palette.accent,
        hover_color=palette.accent_hover,
        text_color="#ffffff",
        font=ui_font(11, "bold"),
        command=confirm,
    ).pack(side="right", padx=(0, 8))

    win.protocol("WM_DELETE_WINDOW", skip)
    win.bind("<Return>", confirm)
    win.bind("<Escape>", skip)

    def poll_cancel() -> None:
        if cancel is not None and cancel.cancelled:
            skip()
            return
        try:
            win.after(200, poll_cancel)
        except Exception:  # noqa: BLE001 - 窗口已销毁
            pass

    win.after(200, poll_cancel)

    # 居中到主窗口
    try:
        win.update_idletasks()
        x = master.winfo_rootx() + max(0, (master.winfo_width() - 640) // 2)
        y = master.winfo_rooty() + max(0, (master.winfo_height() - 270) // 2)
        win.geometry(f"640x270+{x}+{y}")
    except Exception:  # noqa: BLE001
        pass

    win.after(80, entry.focus_set)
    win.wait_window()
    return result["link"]
