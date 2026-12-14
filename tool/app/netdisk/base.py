"""网盘适配器统一接口。

各家 API 差异极大，但流水线只关心三件事：
    download(remote, local)   把远端文件拉到本地
    upload(local, remote_dir) 把本地文件传上去
    check()                   凭据是否可用

因此用 ABC 收口，具体实现放在同目录下各文件里。
失败一律抛 StorageError，由流水线统一捕获并汇总到报告。
"""

from __future__ import annotations

import abc
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import requests

from ..core.process import CancelToken


class StorageError(RuntimeError):
    """网盘操作失败（网络、鉴权、配额、权限）。"""


class StorageAuthError(StorageError):
    """凭据无效或过期，需要用户重新授权。"""


@dataclass
class RemoteEntry:
    """远端文件/目录条目。"""

    path: str
    name: str
    is_dir: bool = False
    size: int = 0
    #: 各家自己的标识（百度 fs_id、Graph item id、夸克 fid ...）
    entry_id: str = ""


@dataclass
class TransferReport:
    """一次传输的结果。"""

    ok: bool
    path: str = ""
    size: int = 0
    message: str = ""
    #: 远端最终路径（上传后可能被重命名）
    remote_path: str = ""
    #: 远端文件标识（百度 fs_id、Graph item id、夸克 fid），创建分享时要用
    entry_id: str = ""
    retries: int = 0


@dataclass
class ShareLink:
    """一个分享链接。"""

    url: str
    platform: str = ""
    #: 访问码 / 提取码（有的盘叫 pwd，有的叫提取码）
    password: str = ""
    extraction_code: str = ""
    #: 是否永久有效
    permanent: bool = True

    def summary(self) -> str:
        parts = [self.platform or "分享"]
        parts.append("永久" if self.permanent else "限时")
        if self.extraction_code or self.password:
            parts.append(f"提取码 {self.extraction_code or self.password}")
        return "，".join(parts)


ProgressCallback = Callable[[int, str], None]
LogCallback = Callable[[str], None]


class StorageAdapter(abc.ABC):
    """所有网盘的公共接口。

    子类至少实现 check / upload；download 按需实现（只有百度需要下载源）。
    """

    #: 适配器标识，与配置里的 kind 对应
    kind: str = ""
    #: 界面展示名
    label: str = ""
    #: 需要在 credentials 里提供哪些键（界面据此生成表单）
    required_credentials: tuple[str, ...] = ()

    def __init__(
        self,
        credentials: dict[str, str] | None = None,
        *,
        remote_dir: str = "/",
        chunk_size_mb: int = 8,
        retries: int = 3,
        proxy: dict[str, str] | None = None,
    ) -> None:
        self.credentials = dict(credentials or {})
        self.remote_dir = remote_dir or "/"
        self.chunk_size = max(1, chunk_size_mb) * 1024 * 1024
        self.retries = max(1, retries)
        #: requests 的 proxies 映射；空表示直连
        self.proxy = dict(proxy or {})

    def _new_session(self) -> "requests.Session":
        """建一个带代理的 requests 会话。

        子类都用它建会话，代理设置才会生效。
        """
        session = requests.Session()
        if self.proxy:
            session.proxies.update(self.proxy)
        return session

    # ---------------------------------------------------------------- 校验

    @abc.abstractmethod
    def check(self) -> bool:
        """验证凭据有效。无效请抛 StorageAuthError 并给出可读原因。"""

    def missing_credentials(self) -> list[str]:
        return [key for key in self.required_credentials if not self.credentials.get(key)]

    # ---------------------------------------------------------------- 传输

    @abc.abstractmethod
    def upload(
        self,
        local: Path,
        *,
        cancel: CancelToken | None = None,
        on_progress: ProgressCallback | None = None,
        on_log: LogCallback | None = None,
    ) -> TransferReport:
        """上传本地文件到 self.remote_dir。"""

    def download(
        self,
        remote: str,
        local: Path,
        *,
        cancel: CancelToken | None = None,
        on_progress: ProgressCallback | None = None,
        on_log: LogCallback | None = None,
    ) -> TransferReport:
        """从远端下载到本地。默认不支持。"""
        raise StorageError(f"{self.label or self.kind} 不支持下载")

    def create_share(
        self,
        remote_path: str,
        *,
        permanent: bool = True,
        password: str = "",
    ) -> ShareLink:
        """为已上传的文件创建分享链接。

        默认不支持：阿里云盘等需要额外开放平台权限，
        调用方应当捕获 StorageError 并降级（文章里就不带下载项）。
        """
        raise StorageError(f"{self.label or self.kind} 不支持创建分享链接")

    def close(self) -> None:
        """释放会话等资源。"""


@dataclass
class Registry:
    """适配器注册表：kind -> 类。"""

    _items: dict[str, type[StorageAdapter]] = field(default_factory=dict)

    def register(self, adapter: type[StorageAdapter]) -> type[StorageAdapter]:
        if not adapter.kind:
            raise ValueError(f"{adapter.__name__} 缺少 kind")
        self._items[adapter.kind] = adapter
        return adapter

    def get(self, kind: str) -> type[StorageAdapter]:
        try:
            return self._items[kind]
        except KeyError as exc:
            raise StorageError(f"未知的存储类型: {kind}") from exc

    def kinds(self) -> list[str]:
        return sorted(self._items)

    def all(self) -> list[type[StorageAdapter]]:
        return [self._items[k] for k in self.kinds()]


registry = Registry()
