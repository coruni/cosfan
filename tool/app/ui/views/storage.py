"""存储页：每个网盘一张卡片，凭据字段按 adapter 声明生成。

状态放在 `app.storage_items`（kind → {enabled, remote_dir, credentials}），
保存 / 测试连接都从那里取，页面只负责画。
"""

from __future__ import annotations

from functools import partial
from typing import Any

import pyzed as pz
from pyzed import ui

from ...netdisk import available_kinds
from . import common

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


def build(app: Any) -> Any:
    adapters = available_kinds()
    cards = [_card(app, adapter) for adapter in adapters]

    header = pz.flex(
        [
            pz.flex(
                [
                    ui.heading("存储", level=3),
                    ui.label(
                        "打包完成的 .7z.lz4 会同时上传到已启用的网盘",
                        size="sm",
                        color="text_muted",
                    ),
                ],
                align="center",
                gap=10,
            ),
            pz.space(width="fill"),
            ui.button("保存设置", icon="save", size="sm", on_press=app.save_settings),
        ],
        align="center",
    )

    enabled = [item["display_name"] for item in app.storage_items.values() if item["enabled"]]
    footer_note = ui.callout(
        "已启用：" + ("、".join(enabled) if enabled else "无"),
        "凭据只保存在本机 config/settings.json，不会上传到任何服务器。",
        tint="success" if enabled else "hint",
        icon="shield",
    )

    return pz.column(
        [
            header,
            pz.scrollable(
                pz.column([*cards, footer_note], spacing=10, padding=(0, 2, 8, 2)),
                height="fill",
            ),
        ],
        spacing=10,
        padding=12,
        height="fill",
    )


def _card(app: Any, adapter: type) -> Any:
    kind = adapter.kind
    item = app.storage_items.setdefault(
        kind,
        {"enabled": False, "remote_dir": "/", "credentials": {}, "display_name": adapter.label},
    )
    labels = CREDENTIAL_LABELS.get(kind, {})
    for key in labels:
        item["credentials"].setdefault(key, "")

    enabled_switch = ui.switch(
        bool(item["enabled"]),
        partial(app.set_storage_enabled, kind),
        label="启用上传到此处",
    )

    rows: list[Any] = [
        pz.flex(
            [
                enabled_switch,
                pz.space(width="fill"),
                ui.input(
                    item["remote_dir"] or "/",
                    partial(app.set_storage_field, kind, "__remote_dir__"),
                    placeholder="/ 上传目录",
                    width=220,
                    size="sm",
                    mono=True,
                    icon="folder",
                ),
            ],
            align="center",
            gap=10,
        )
    ]

    credentials = []
    for key, label in labels.items():
        credentials.append(
            common.form_row(
                label,
                ui.input(
                    item["credentials"].get(key, ""),
                    partial(app.set_storage_field, kind, key),
                    placeholder="未填写",
                    size="sm",
                    secure=key in SECRET_KEYS,
                    mono=key in SECRET_KEYS,
                    id=f"cred-{kind}-{key}",
                ),
                vertical=True,
            )
        )
    if credentials:
        rows.append(pz.grid(credentials, columns=["1fr", "1fr"], spacing=12, width="fill"))

    status = app.storage_status.get(kind, "")
    result = (
        ui.callout(status, tint=app.storage_status_tint(kind), icon=None)
        if status
        else None
    )

    content = pz.column([*rows, result], spacing=10)

    return ui.card(
        content,
        title=adapter.label,
        footer=[
            ui.button(
                "测试连接",
                icon="plug-zap",
                variant="ghost",
                size="sm",
                loading=app.storage_busy.get(kind, False),
                on_press=partial(app.test_storage, kind),
            ),
            ui.label(kind, size="sm", color="text_placeholder", mono=True),
        ],
    )


__all__ = ["CREDENTIAL_LABELS", "SECRET_KEYS", "build"]
