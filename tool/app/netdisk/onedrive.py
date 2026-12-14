"""OneDrive / SharePoint 适配器（Microsoft Graph API）。

同一个实现覆盖两者 —— SharePoint 只是把根路径换成 /sites/{site_id}/drive，
鉴权与上传流程完全相同，所以用一个 `variant` 参数区分。

上传流程：
    ≤4MB   直接 PUT /content
    >4MB   创建 upload session，按区间 PUT 分片，最后一段带上返回的 nextExpectedRanges

凭据（refresh_token 模式，推荐）：
    refresh_token  长期有效，靠它换 access_token
    client_id      应用（企业应用注册）的 client id
    tenant_id      租户 id，个人版填 common
    site_id        SharePoint 专用（如 contoso.sharepoint.com,xxx,yyy）

也支持直接填 access_token（临时调试用，1 小时过期）。
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import requests

from ..core.process import CancelToken, human_size
from .base import (
    ProgressCallback,
    ShareLink,
    StorageAdapter,
    StorageAuthError,
    StorageError,
    TransferReport,
    registry,
)

GRAPH = "https://graph.microsoft.com/v1.0"
TOKEN_URL = "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"

#: Graph 简单上传上限 4MB，超过必须用 upload session
SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024
#: 分片必须是 320KB 的整数倍，这里取 10 片 320KB = 3.2MB
UPLOAD_CHUNK = 320 * 1024 * 10


class GraphStorage(StorageAdapter):
    """Graph 系存储的共同实现。"""

    kind = "onedrive"
    label = "OneDrive"
    variant = "onedrive"
    required_credentials = ("refresh_token", "client_id")

    def __init__(self, credentials: dict[str, str] | None = None, **kwargs: Any) -> None:
        super().__init__(credentials, **kwargs)
        self.session = self._new_session()
        self._token = self.credentials.get("access_token", "")
        self._expires_at = 0.0

    # ---------------------------------------------------------------- 鉴权

    def _drive_root(self) -> str:
        """拼出 drive 根路径。SharePoint 需要 site_id。"""
        if self.variant == "sharepoint":
            site_id = self.credentials.get("site_id", "").strip()
            if not site_id:
                raise StorageAuthError("SharePoint 需要填写 site_id")
            return f"{GRAPH}/sites/{site_id}/drive"
        # 个人版 / 商业版 OneDrive 都走 /me/drive
        return f"{GRAPH}/me/drive"

    def _refresh(self) -> str:
        refresh_token = self.credentials.get("refresh_token", "")
        client_id = self.credentials.get("client_id", "")
        if not (refresh_token and client_id):
            raise StorageAuthError("缺少 refresh_token / client_id，无法续期")

        tenant = self.credentials.get("tenant_id", "common") or "common"
        response = self.session.post(
            TOKEN_URL.format(tenant=tenant),
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "client_id": client_id,
                "client_secret": self.credentials.get("client_secret", ""),
                "scope": "https://graph.microsoft.com/.default offline_access",
            },
            timeout=30,
        )
        payload = response.json()
        if "access_token" not in payload:
            raise StorageAuthError(f"Graph 续期失败: {payload.get('error_description', payload)}")

        self._token = payload["access_token"]
        self.credentials["access_token"] = self._token
        if payload.get("refresh_token"):
            self.credentials["refresh_token"] = payload["refresh_token"]
        self._expires_at = time.time() + float(payload.get("expires_in", 3600)) - 60
        return self._token

    def token(self) -> str:
        if not self._token or (self._expires_at and time.time() >= self._expires_at):
            self._refresh()
        if not self._token:
            raise StorageAuthError("没有可用的 access_token")
        return self._token

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token()}", **(extra or {})}

    # ---------------------------------------------------------------- 校验

    def check(self) -> bool:
        if self.missing_credentials() and not self._token:
            raise StorageAuthError(f"缺少凭据: {', '.join(self.missing_credentials())}")
        response = self.session.get(f"{self._drive_root()}/root", headers=self._headers(), timeout=30)
        if response.status_code == 401:
            self._refresh()
            response = self.session.get(f"{self._drive_root()}/root", headers=self._headers(), timeout=30)
        if response.status_code != 200:
            raise StorageAuthError(f"无法访问云盘根目录（HTTP {response.status_code}）")
        return True

    def quota(self) -> tuple[int, int]:
        response = self.session.get(f"{self._drive_root()}", headers=self._headers(), timeout=30)
        data = response.json()
        return int(data.get("quota", {}).get("used", 0)), int(data.get("quota", {}).get("total", 0))

    # ---------------------------------------------------------------- 上传

    def _item_path(self, name: str) -> str:
        """拼 remote_dir + 文件名，做 URL 编码。"""
        from urllib.parse import quote

        directory = self.remote_dir.strip("/")
        full = f"{directory}/{name}" if directory else name
        return quote(full, safe="/")

    def upload(
        self,
        local: Path,
        *,
        cancel: CancelToken | None = None,
        on_progress: ProgressCallback | None = None,
        on_log: Callable[[str], None] | None = None,
    ) -> TransferReport:
        if not local.is_file():
            raise StorageError(f"文件不存在: {local}")

        size = local.stat().st_size
        url = f"{self._drive_root()}/root:/{self._item_path(local.name)}:/content"

        if on_log:
            on_log(f"{self.label} 上传: {local.name} ({human_size(size)})")

        try:
            if size <= SIMPLE_UPLOAD_LIMIT:
                with local.open("rb") as handle:
                    response = self.session.put(url, headers=self._headers(), data=handle, timeout=300)
                if response.status_code not in (200, 201):
                    raise StorageError(f"上传失败 HTTP {response.status_code}: {response.text[:200]}")
            else:
                self._upload_chunked(local, size, cancel, on_progress, on_log)

            if on_progress:
                on_progress(100, "上传完成")
            if on_log:
                on_log(f"{self.label} 上传完成: {local.name}")

            return TransferReport(
                ok=True,
                path=str(local),
                size=size,
                remote_path=f"{self.remote_dir.rstrip('/')}/{local.name}",
            )
        except (requests.RequestException, StorageError) as exc:
            return TransferReport(ok=False, path=str(local), message=str(exc))

    # ---------------------------------------------------------------- 分享

    def create_share(
        self,
        remote_path: str,
        *,
        permanent: bool = True,
        password: str = "",
    ) -> ShareLink:
        """创建匿名查看链接。

        Graph 的 createLink 只有 view/edit 两种权限，「永久」与否由租户的
        共享策略决定，这里只能请求匿名链接——password 参数被忽略。
        """
        name = remote_path.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
        url = f"{self._drive_root()}/root:/{self._item_path(name)}:/createLink"
        response = self.session.post(
            url,
            headers=self._headers({"Content-Type": "application/json"}),
            json={"type": "view", "scope": "anonymous"},
            timeout=60,
        )
        if response.status_code not in (200, 201):
            raise StorageError(f"创建分享链接失败 HTTP {response.status_code}: {response.text[:200]}")

        data = response.json()
        link = str((data.get("link") or {}).get("webUrl") or "")
        if not link:
            raise StorageError("Graph 未返回分享链接")

        return ShareLink(url=link, platform=self.label, permanent=permanent)

    def _upload_chunked(
        self,
        local: Path,
        size: int,
        cancel: CancelToken | None,
        on_progress: ProgressCallback | None,
        on_log: Callable[[str], None] | None,
    ) -> None:
        session_url = f"{self._drive_root()}/root:/{self._item_path(local.name)}:/createUploadSession"
        created = self.session.post(
            session_url,
            headers=self._headers({"Content-Type": "application/json"}),
            json={"item": {"@microsoft.graph.conflictBehavior": "replace"}},
            timeout=60,
        )
        if created.status_code not in (200, 201):
            raise StorageError(f"创建上传会话失败 HTTP {created.status_code}: {created.text[:200]}")

        upload_url = created.json().get("uploadUrl", "")
        if not upload_url:
            raise StorageError("上传会话未返回 uploadUrl")

        offset = 0
        with local.open("rb") as handle:
            while offset < size:
                if cancel is not None:
                    cancel.raise_if_cancelled()
                handle.seek(offset)
                chunk = handle.read(UPLOAD_CHUNK)
                if not chunk:
                    break

                end = offset + len(chunk) - 1
                response = requests.put(
                    upload_url,
                    headers={
                        "Content-Length": str(len(chunk)),
                        "Content-Range": f"bytes {offset}-{end}/{size}",
                    },
                    data=chunk,
                    timeout=600,
                )
                if response.status_code not in (200, 202):
                    raise StorageError(f"分块上传失败 HTTP {response.status_code}: {response.text[:200]}")

                offset = end + 1
                if on_progress:
                    on_progress(int(offset / size * 100), human_size(offset))

    def close(self) -> None:
        self.session.close()


@registry.register
class OneDriveStorage(GraphStorage):
    kind = "onedrive"
    label = "OneDrive"
    variant = "onedrive"


@registry.register
class SharePointStorage(GraphStorage):
    kind = "sharepoint"
    label = "SharePoint"
    variant = "sharepoint"
    required_credentials = ("refresh_token", "client_id", "site_id")
