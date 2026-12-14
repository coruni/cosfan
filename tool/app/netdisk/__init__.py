"""网盘适配器包。

导入本包即完成所有适配器注册（各模块用 @registry.register 装饰）。
"""

from __future__ import annotations

from ..core.config import StorageAccount
from . import aliyun, baidu, onedrive, quark  # noqa: F401 - 导入即注册
from .base import (
    ProgressCallback,
    Registry,
    RemoteEntry,
    ShareLink,
    StorageAdapter,
    StorageAuthError,
    StorageError,
    TransferReport,
    registry,
)


def create(
    account: StorageAccount,
    *,
    chunk_size_mb: int = 8,
    retries: int = 3,
    proxy: dict[str, str] | None = None,
) -> StorageAdapter:
    """按配置实例化适配器。"""
    adapter_cls = registry.get(account.kind)
    return adapter_cls(
        account.credentials,
        remote_dir=account.remote_dir or "/",
        chunk_size_mb=chunk_size_mb,
        retries=retries,
        proxy=proxy,
    )


def available_kinds() -> list[type[StorageAdapter]]:
    return registry.all()


__all__ = [
    "ProgressCallback",
    "Registry",
    "RemoteEntry",
    "ShareLink",
    "StorageAdapter",
    "StorageAuthError",
    "StorageError",
    "TransferReport",
    "available_kinds",
    "create",
    "registry",
]
