"""阿里云盘适配器（官方 Open API）。

上传流程：
    1. create   申请上传，拿到 upload_id 和一组分片地址
    2. PUT      按分片地址逐段上传（官方推荐 1MB 一段，这里用 4MB 减少请求数）
    3. complete 提交 upload_id，文件落盘

凭据：
    refresh_token  阿里云盘开放平台授权拿到的长期令牌
    client_id / client_secret  开发者应用凭证
    drive_id       可选；不填则自动取默认盘

接口文档：https://www.yuque.com/aliyundrive/developer
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

import requests

from ..core.process import CancelToken, human_size
from .base import (
    ProgressCallback,
    StorageAdapter,
    StorageAuthError,
    StorageError,
    TransferReport,
    registry,
)

API = "https://openapi.alipan.com"
TOKEN_URL = f"{API}/oauth/access_token"
#: 分片大小；官方要求 ≥100KB，4MB 在请求数与内存间比较平衡
PART_SIZE = 4 * 1024 * 1024


@registry.register
class AliyunStorage(StorageAdapter):
    kind = "aliyun"
    label = "阿里云盘"
    required_credentials = ("refresh_token", "client_id")

    def __init__(self, credentials: dict[str, str] | None = None, **kwargs: Any) -> None:
        super().__init__(credentials, **kwargs)
        self.session = self._new_session()
        self.session.headers.update({"Content-Type": "application/json"})
        self._token = self.credentials.get("access_token", "")
        self._expires_at = 0.0
        self._drive_id = self.credentials.get("drive_id", "")

    # ---------------------------------------------------------------- 鉴权

    def _refresh(self) -> str:
        refresh_token = self.credentials.get("refresh_token", "")
        client_id = self.credentials.get("client_id", "")
        client_secret = self.credentials.get("client_secret", "")
        if not (refresh_token and client_id):
            raise StorageAuthError("缺少 refresh_token / client_id")

        response = self.session.post(
            TOKEN_URL,
            json={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "client_id": client_id,
                "client_secret": client_secret,
            },
            timeout=30,
        )
        payload = response.json()
        if "access_token" not in payload:
            raise StorageAuthError(f"阿里云盘续期失败: {payload.get('message', payload)}")

        self._token = payload["access_token"]
        self.credentials["access_token"] = self._token
        if payload.get("refresh_token"):
            self.credentials["refresh_token"] = payload["refresh_token"]
        self._expires_at = time.time() + float(payload.get("expires_in", 7200)) - 120
        return self._token

    def token(self) -> str:
        if not self._token or (self._expires_at and time.time() >= self._expires_at):
            self._refresh()
        if not self._token:
            raise StorageAuthError("没有可用的 access_token")
        return self._token

    def _headers(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token()}", "Content-Type": "application/json"}

    def _request(self, method: str, path: str, **kwargs: Any) -> dict[str, Any]:
        url = f"{API}{path}"
        response = self.session.request(method, url, headers=self._headers(), timeout=60, **kwargs)

        if response.status_code in (401, 403):
            self._refresh()
            response = self.session.request(method, url, headers=self._headers(), timeout=60, **kwargs)

        if response.status_code >= 400:
            try:
                detail = response.json()
                message = detail.get("message") or detail.get("code") or response.text[:200]
            except ValueError:
                message = response.text[:200]
            raise StorageError(f"阿里云盘接口错误 HTTP {response.status_code}: {message}")
        return response.json()

    # ---------------------------------------------------------------- 校验

    def drive_id(self) -> str:
        if self._drive_id:
            return self._drive_id
        payload = self._request("POST", "/adrive/v1.0/user/getDriveInfo")
        self._drive_id = payload.get("default_drive_id", "") or payload.get("resource_drive_id", "")
        if not self._drive_id:
            raise StorageAuthError("无法获取默认网盘 ID")
        self.credentials["drive_id"] = self._drive_id
        return self._drive_id

    def check(self) -> bool:
        if self.missing_credentials():
            raise StorageAuthError(f"缺少凭据: {', '.join(self.missing_credentials())}")
        self.drive_id()
        return True

    # ---------------------------------------------------------------- 目录

    def _parent_id(self, remote_dir: str) -> str:
        """按路径逐级找目录，找不到就建。根目录是 'root'。"""
        drive_id = self.drive_id()
        parent = "root"
        for part in [p for p in remote_dir.strip("/").split("/") if p]:
            payload = self._request(
                "POST",
                "/adrive/v1.0/openFile/list",
                json={
                    "drive_id": drive_id,
                    "parent_file_id": parent,
                    "limit": 100,
                    "marker": "",
                    "order_by": "name",
                    "order_direction": "ASC",
                },
            )
            items = payload.get("items", []) or []
            match = next(
                (item for item in items if item.get("name") == part and item.get("type") == "folder"),
                None,
            )
            if match:
                parent = match["file_id"]
                continue

            created = self._request(
                "POST",
                "/adrive/v1.0/openFile/create",
                json={
                    "drive_id": drive_id,
                    "parent_file_id": parent,
                    "name": part,
                    "type": "folder",
                    "check_name_mode": "refuse",
                },
            )
            parent = created.get("file_id", "")
            if not parent:
                raise StorageError(f"创建阿里云盘目录失败: {part}")
        return parent

    # ---------------------------------------------------------------- 上传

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
        name = local.name

        if on_log:
            on_log(f"阿里云盘上传: {name} ({human_size(size)})")

        try:
            drive_id = self.drive_id()
            parent_id = self._parent_id(self.remote_dir)

            created = self._request(
                "POST",
                "/adrive/v1.0/openFile/create",
                json={
                    "drive_id": drive_id,
                    "parent_file_id": parent_id,
                    "name": name,
                    "type": "file",
                    "size": size,
                    "check_name_mode": "auto_rename",
                    "content_hash_name": "sha1",
                },
            )

            # 秒传：服务端已有同样文件
            if created.get("rapid_upload"):
                if on_log:
                    on_log("阿里云盘秒传成功")
                if on_progress:
                    on_progress(100, "秒传完成")
                return TransferReport(ok=True, path=str(local), size=size, remote_path=self.remote_dir)

            upload_id = created.get("upload_id", "")
            part_infos = created.get("part_info_list", []) or []
            file_id = created.get("file_id", "")
            if not (upload_id and part_infos and file_id):
                raise StorageError(f"create 未返回完整上传信息: {created}")

            self._upload_parts(local, part_infos, cancel, on_progress)

            self._request(
                "POST",
                "/adrive/v1.0/openFile/complete",
                json={"drive_id": drive_id, "file_id": file_id, "upload_id": upload_id},
            )

            if on_progress:
                on_progress(100, "上传完成")
            if on_log:
                on_log(f"阿里云盘上传完成: {name}")

            return TransferReport(ok=True, path=str(local), size=size, remote_path=self.remote_dir)

        except (requests.RequestException, StorageError) as exc:
            return TransferReport(ok=False, path=str(local), message=str(exc))

    def _upload_parts(
        self,
        local: Path,
        part_infos: list[dict[str, Any]],
        cancel: CancelToken | None,
        on_progress: ProgressCallback | None,
    ) -> None:
        """按服务端给的分片地址逐段 PUT。

        阿里云盘返回的 part_info_list 已包含每段的序号与 URL，
        所以不需要自己计算 Content-Range，直接按 part_number 取偏移即可。
        """
        total = len(part_infos)
        with local.open("rb") as handle:
            for index, info in enumerate(part_infos):
                if cancel is not None:
                    cancel.raise_if_cancelled()

                part_number = int(info.get("part_number", index + 1))
                url = info.get("upload_url", "")
                if not url:
                    continue

                offset = (part_number - 1) * PART_SIZE
                handle.seek(offset)
                chunk = handle.read(PART_SIZE)
                if not chunk:
                    continue

                response = requests.put(
                    url,
                    data=chunk,
                    headers={"Content-Length": str(len(chunk))},
                    timeout=600,
                )
                if response.status_code not in (200, 201, 204):
                    raise StorageError(
                        f"分片 {part_number} 上传失败 HTTP {response.status_code}: {response.text[:200]}"
                    )

                if on_progress and total:
                    on_progress(int((index + 1) / total * 100), f"第 {index + 1}/{total} 片")

    def close(self) -> None:
        self.session.close()
