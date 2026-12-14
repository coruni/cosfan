"""存储页：配置各网盘的授权与上传目录。

界面按适配器声明的 required_credentials 动态生成输入框，
所以以后加新网盘只要实现适配器、在这里补个中文标签即可。
"""

from __future__ import annotations

import threading
import tkinter as tk
from typing import TYPE_CHECKING

import customtkinter as ctk

from ...core.config import StorageAccount
from ...netdisk import available_kinds, create as create_storage
from ..theme import METRICS, ui_font
from ..widgets import Card, DeferredBuild, Hint, ToggleRow

if TYPE_CHECKING:
    from ..app import AppController


#: 凭据字段的中文说明。百度二选一：Cookie 或 access_token。
CREDENTIAL_LABELS: dict[str, dict[str, str]] = {
    "baidu": {
        "cookie": "Cookie（含 BDUSS，个人账号上传/下载/分享；推荐）",
        "access_token": "access_token（OAuth 授权码，开发者应用可选）",
        "refresh_token": "refresh_token（自动续期，配 token 时建议填）",
        "app_key": "app_key（API Key，配 token 时用）",
        "app_secret": "app_secret（Secret Key，配 token 时用）",
    },
    "onedrive": {
        "refresh_token": "refresh_token",
        "client_id": "client_id（应用 ID）",
        "client_secret": "client_secret",
        "tenant_id": "tenant_id（默认 common）",
    },
    "sharepoint": {
        "refresh_token": "refresh_token",
        "client_id": "client_id（应用 ID）",
        "client_secret": "client_secret",
        "site_id": "site_id（站点 ID）",
        "tenant_id": "tenant_id（默认 common）",
    },
    "quark": {
        "cookie": "Cookie（浏览器复制，需含 __puus）",
    },
    "aliyun": {
        "refresh_token": "refresh_token",
        "client_id": "client_id",
        "client_secret": "client_secret",
        "drive_id": "drive_id（留空自动获取）",
    },
}

#: 敏感字段做遮蔽显示
SECRET_KEYS = {"access_token", "refresh_token", "client_secret", "app_secret", "cookie", "app_key"}


class StoragePage(ctk.CTkFrame):
    def __init__(self, master: tk.Misc, controller: AppController) -> None:
        palette = controller.palette
        super().__init__(master, fg_color=palette.bg)
        self.controller = controller
        self.palette = palette

        # kind -> 控件集合
        self.widgets: dict[str, dict[str, object]] = {}
        self._build()

    def _build(self) -> None:
        p = self.palette

        header = ctk.CTkFrame(self, fg_color="transparent")
        header.pack(fill="x", pady=(0, 8))

        ctk.CTkLabel(
            header,
            text="存储与上传",
            font=ui_font(18, "bold"),
            text_color=p.text,
            anchor="w",
        ).pack(side="left")

        ctk.CTkButton(
            header,
            text="保存设置",
            width=96,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.accent,
            hover_color=p.accent_hover,
            text_color="#ffffff",
            font=ui_font(12, "bold"),
            command=self._on_save,
        ).pack(side="right")

        scroll = ctk.CTkScrollableFrame(self, fg_color="transparent")
        scroll.pack(fill="both", expand=True)

        Hint(
            scroll,
            text="开启后，打包完成的 .7z.lz4 会自动上传到对应网盘。可同时启用多个。"
            "凭据只保存在本机 config/settings.json。",
            palette=p,
            wrap=880,
        ).pack(fill="x", pady=(0, 12))

        # 五个网盘卡片一次建完要一秒多，分帧建，界面先出来
        self._builders = DeferredBuild(
            self,
            [
                (lambda cls=adapter_cls: self._build_storage_card(scroll, cls))
                for adapter_cls in available_kinds()
            ],
        )
        self._builders.start()

    def ensure_ready(self) -> None:
        """补齐延迟构建的卡片（保存前调用）。"""
        builders = getattr(self, "_builders", None)
        if builders is not None:
            builders.flush()

    def _on_save(self) -> None:
        self.controller.save_settings()
        enabled = [a.display_name for a in self.collect() if a.enabled]
        self.controller.log(
            f"存储配置已保存，启用：{'、'.join(enabled) if enabled else '无'}", "success"
        )

    def _build_storage_card(self, parent: tk.Misc, adapter_cls) -> None:
        p = self.palette
        existing = next(
            (s for s in self.controller.settings.storages if s.kind == adapter_cls.kind), None
        )
        account = existing or StorageAccount(kind=adapter_cls.kind, display_name=adapter_cls.label)

        card = Card(parent, palette=p, title=adapter_cls.label, subtitle=adapter_cls.kind)
        card.pack(fill="x", pady=(0, METRICS.gap))

        toggle = ToggleRow(
            card.content,
            palette=p,
            title="启用上传到此处",
            hint="关闭时仅保存配置、不上传",
            value=account.enabled,
        )
        toggle.pack(fill="x", pady=(0, 10))

        # 远端目录
        dir_row = ctk.CTkFrame(card.content, fg_color="transparent")
        dir_row.pack(fill="x", pady=(0, 8))
        ctk.CTkLabel(
            dir_row, text="上传目录", font=ui_font(12), text_color=p.text_muted, width=80, anchor="w"
        ).pack(side="left")
        dir_entry = ctk.CTkEntry(
            dir_row,
            height=32,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            border_color=p.border,
            text_color=p.text,
            font=ui_font(12),
        )
        dir_entry.pack(side="left", fill="x", expand=True)
        dir_entry.insert(0, account.remote_dir or "/")

        # 凭据输入
        labels = CREDENTIAL_LABELS.get(adapter_cls.kind, {})
        entries: dict[str, ctk.CTkEntry] = {}

        for key in labels:
            row = ctk.CTkFrame(card.content, fg_color="transparent")
            row.pack(fill="x", pady=(0, 6))

            ctk.CTkLabel(
                row,
                text=labels[key],
                font=ui_font(11),
                text_color=p.text_muted,
                width=250,
                anchor="w",
            ).pack(side="left")

            entry = ctk.CTkEntry(
                row,
                height=30,
                corner_radius=METRICS.radius_sm,
                fg_color=p.surface_alt,
                border_color=p.border,
                text_color=p.text,
                font=ui_font(11),
                show="●" if key in SECRET_KEYS else None,
            )
            entry.pack(side="left", fill="x", expand=True)
            value = account.credentials.get(key, "")
            if value:
                entry.insert(0, value)
            entries[key] = entry

        # 测试连接
        status = ctk.CTkLabel(
            card.content, text="", font=ui_font(11), text_color=p.text_dim, anchor="w"
        )
        status.pack(fill="x", pady=(4, 0))

        def test_connection() -> None:
            status.configure(text="正在检查…", text_color=p.text_muted)
            snapshot = StorageAccount(
                kind=adapter_cls.kind,
                display_name=adapter_cls.label,
                enabled=True,
                remote_dir=dir_entry.get().strip() or "/",
                credentials={k: e.get().strip() for k, e in entries.items()},
            )
            # 网络请求不能占着主线程，否则整个窗口会假死几秒。
            # 结果放进 result 列表，由 after 轮询搬回主线程。
            result: list[str] = []

            def work() -> None:
                try:
                    adapter = create_storage(snapshot)
                    adapter.check()
                    adapter.close()
                    result.append("")
                except Exception as exc:  # noqa: BLE001 - 直接展示原因
                    result.append(str(exc))

            threading.Thread(target=work, name="storage-check", daemon=True).start()

            def poll() -> None:
                if not result:
                    self.after(120, poll)
                    return
                if result[0]:
                    status.configure(text=f"✗ {result[0]}", text_color=p.error)
                else:
                    status.configure(text="✓ 凭据可用", text_color=p.success)

            self.after(120, poll)

        ctk.CTkButton(
            card.content,
            text="测试连接",
            width=96,
            height=30,
            corner_radius=METRICS.radius_sm,
            fg_color=p.surface_alt,
            hover_color=p.hover,
            text_color=p.text,
            font=ui_font(11),
            command=test_connection,
        ).pack(anchor="w", pady=(2, 0))

        self.widgets[adapter_cls.kind] = {
            "adapter": adapter_cls,
            "toggle": toggle,
            "dir": dir_entry,
            "entries": entries,
        }

    # ---------------------------------------------------------------- 收集

    def collect(self) -> list[StorageAccount]:
        """把界面状态收敛回配置对象。"""
        self.ensure_ready()
        accounts: list[StorageAccount] = []
        for kind, widgets in self.widgets.items():
            adapter_cls = widgets["adapter"]  # type: ignore[index]
            toggle: ToggleRow = widgets["toggle"]  # type: ignore[assignment]
            dir_entry: ctk.CTkEntry = widgets["dir"]  # type: ignore[assignment]
            entries: dict[str, ctk.CTkEntry] = widgets["entries"]  # type: ignore[assignment]

            accounts.append(
                StorageAccount(
                    kind=kind,
                    display_name=getattr(adapter_cls, "label", kind),
                    enabled=toggle.value,
                    remote_dir=dir_entry.get().strip() or "/",
                    credentials={k: e.get().strip() for k, e in entries.items()},
                )
            )
        return accounts

    def reload(self) -> None:
        """外部改动设置后重建界面。"""
        for child in self.winfo_children():
            child.destroy()
        self.widgets.clear()
        self._build()
