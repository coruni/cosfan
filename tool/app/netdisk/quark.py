"""夸克网盘适配器。

夸克没有公开 API，这里用的是网页版/客户端在用的内部接口，
凭据是浏览器 Cookie（关键字段 `__puus`）。

上传流程：
    1. pre    提交文件名/大小/sha1，拿到 task_id 与上传域名
    2. auth   换到实际的 OSS 上传凭证（auth_info）
    3. PUT    直接把文件推到 OSS（一次 PUT，无需分片，官方客户端也是这么做的）
    4. finish 提交 task_id 与 OSS 返回的 etag，文件才出现

风险提示：
    内部接口随时可能变更或加风控；Cookie 过期也需要重新获取。
    因此这里所有失败都会带原始响应片段，便于排查。
"""

from __future__ import annotations

import base64
import hashlib
import json
import posixpath
from collections.abc import Callable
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

BASE = "https://drive-pc.quark.cn/1/clouddrive"
#: 夸克要求客户端标识，否则会被风控
COMMON_PARAMS = {"pr": "ucpro", "fr": "pc"}


def _sha1_file(path: Path, cancel: CancelToken | None = None) -> str:
    digest = hashlib.sha1()
    with path.open("rb") as handle:
        while True:
            if cancel is not None:
                cancel.raise_if_cancelled()
            chunk = handle.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


@registry.register
class QuarkStorage(StorageAdapter):
    kind = "quark"
    label = "夸克网盘"
    required_credentials = ("cookie",)

    def __init__(self, credentials: dict[str, str] | None = None, **kwargs: Any) -> None:
        super().__init__(credentials, **kwargs)
        self.session = self._new_session()
        cookie = self.credentials.get("cookie", "")
        self.session.headers.update(
            {
                "Cookie": cookie,
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
                ),
                "Referer": "https://pan.quark.cn/",
                "Origin": "https://pan.quark.cn",
                "Content-Type": "application/json",
            }
        )
        self._fid_cache: dict[str, str] = {}

    # ---------------------------------------------------------------- 基础

    def _get(self, path: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        query = {**COMMON_PARAMS, **(params or {})}
        response = self.session.get(f"{BASE}{path}", params=query, timeout=30)
        return self._parse(response)

    def _post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        response = self.session.post(
            f"{BASE}{path}", params=COMMON_PARAMS, data=json.dumps(payload), timeout=60
        )
        return self._parse(response)

    @staticmethod
    def _parse(response: requests.Response) -> dict[str, Any]:
        if response.status_code == 401:
            raise StorageAuthError("夸克 Cookie 已失效，请重新从浏览器复制")
        try:
            payload = response.json()
        except ValueError as exc:
            raise StorageError(f"夸克返回非 JSON（HTTP {response.status_code}）") from exc

        # code 0 成功；41001 等为业务错误
        if payload.get("code") not in (0, None):
            raise StorageError(f"夸克接口错误 {payload.get('code')}: {payload.get('message')}")
        return payload

    # ---------------------------------------------------------------- 校验

    def check(self) -> bool:
        if self.missing_credentials():
            raise StorageAuthError("缺少夸克 Cookie")
        payload = self._get("/member")
        if "data" not in payload:
            raise StorageAuthError("无法读取夸克账号信息，Cookie 可能已过期")
        return True

    def _folder_fid(self, path: str) -> str:
        """把 /a/b 这样的路径解析成夸克内部 fid。根目录固定为 '0'。"""
        if path in self._fid_cache:
            return self._fid_cache[path]

        current = "0"
        for part in [p for p in path.strip("/").split("/") if p]:
            payload = self._get(
                "/file/sort",
                {
                    "pdir_fid": current,
                    "force": 0,
                    "_page": 1,
                    "_size": 200,
                    "_fetch_total": 1,
                },
            )
            items = payload.get("data", {}).get("list", []) or []
            match = next((item for item in items if item.get("file_name") == part and item.get("dir")), None)

            if match:
                current = match.get("fid", "")
            else:
                created = self._post(
                    "/file",
                    {
                        "pdir_fid": current,
                        "file_name": part,
                        "dir_path": "",
                        "dir_init_lock": False,
                    },
                )
                current = created.get("data", {}).get("fid", "")
                if not current:
                    raise StorageError(f"创建夸克目录失败: {part}")

        self._fid_cache[path] = current
        return current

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
            on_log(f"夸克上传: {name} ({human_size(size)})")

        try:
            sha1 = _sha1_file(local, cancel)
            fid = self._folder_fid(self.remote_dir)

            # 1. pre
            pre = self._post(
                "/file/upload/pre",
                {
                    "model_id": "Default",
                    "parent_id": fid,
                    "file_name": name,
                    "size": size,
                    "format_type": local.suffix.lstrip(".").lower(),
                    "sha1": sha1,
                    "l_sha1": sha1,
                    "pdir_fid": fid,
                    "dir_path": "",
                    "dir_init_lock": False,
                },
            )
            data = pre.get("data", {})
            task_id = data.get("task_id", "")
            if not task_id:
                raise StorageError(f"pre 未返回 task_id: {pre}")

            # 秒传：服务端已存在同样内容
            if data.get("finish"):
                if on_log:
                    on_log("夸克秒传成功（服务端已存在相同文件）")
                if on_progress:
                    on_progress(100, "秒传完成")
                return TransferReport(
                    ok=True,
                    path=str(local),
                    size=size,
                    remote_path=f"{self.remote_dir.rstrip('/')}/{name}",
                    entry_id=str(data.get("fid") or ""),
                )

            # 2. auth 取 OSS 凭证
            auth = self._post(
                "/file/upload/auth",
                {"task_id": task_id, "auth_info": data.get("auth_info", ""), "auth_meta": data.get("auth_meta", "")},
            )
            auth_data = auth.get("data", {})
            bucket = auth_data.get("bucket", "")
            obj_key = auth_data.get("object_key", "")
            auth_key = auth_data.get("auth_key", "")
            upload_url = auth_data.get("upload_url", "")
            if not (bucket and obj_key and upload_url):
                raise StorageError(f"auth 未返回完整上传信息: {auth}")

            # 3. PUT 到 OSS
            # auth_key 就是 OSS 的签名串，直接放进 Authorization；
            # 部分账号走 STS 临时凭证，需要额外带 security-token。
            oss_headers = {
                "Content-Type": auth_data.get("content_type")
                or "application/octet-stream",
                "Authorization": auth_key,
            }
            security_token = auth_data.get("security_token", "")
            if security_token:
                oss_headers["x-oss-security-token"] = security_token
            callback = auth_data.get("callback")
            if isinstance(callback, dict) and callback.get("callbackBody"):
                # 秒传/落盘回调，服务端靠它把 OSS 对象登记成网盘文件
                oss_headers["x-oss-callback"] = base64.b64encode(
                    json.dumps(callback).encode("utf-8")
                ).decode("ascii")

            with local.open("rb") as handle:
                put = requests.put(upload_url, data=handle, headers=oss_headers, timeout=1800)
            if put.status_code not in (200, 201):
                raise StorageError(f"OSS 上传失败 HTTP {put.status_code}: {put.text[:200]}")

            etag = put.headers.get("ETag", "").strip('"')
            if on_progress:
                on_progress(95, "写入网盘")

            # 4. finish
            finished = self._post(
                "/file/upload/finish", {"task_id": task_id, "obj_key": obj_key, "etag": etag}
            )
            fid = str((finished.get("data") or {}).get("fid") or "")

            if on_progress:
                on_progress(100, "上传完成")
            if on_log:
                on_log(f"夸克上传完成: {name}")

            return TransferReport(
                ok=True,
                path=str(local),
                size=size,
                remote_path=f"{self.remote_dir.rstrip('/')}/{name}",
                entry_id=fid,
            )

        except (requests.RequestException, StorageError) as exc:
            return TransferReport(ok=False, path=str(local), message=str(exc))

    # ---------------------------------------------------------------- 分享

    def _file_fid(self, parent: str, name: str) -> str:
        """按文件名在远端目录里找 fid。"""
        folder = self._folder_fid(parent)
        payload = self._get(
            "/file/sort",
            {"pdir_fid": folder, "force": 0, "_page": 1, "_size": 200, "_fetch_total": 1},
        )
        items = (payload.get("data") or {}).get("list") or []
        for item in items:
            if item.get("file_name") == name and not item.get("dir"):
                return str(item.get("fid") or "")
        raise StorageError(f"夸克远端找不到文件: {name}")

    def create_share(
        self,
        remote_path: str,
        *,
        permanent: bool = True,
        password: str = "",
    ) -> ShareLink:
        """创建分享。expired_type=4 是永久（1/2/3 分别为 1/7/30 天）。"""
        name = posixpath.basename(remote_path.rstrip("/"))
        parent = posixpath.dirname(remote_path.rstrip("/")) or self.remote_dir

        fid = self._file_fid(parent, name)
        payload: dict[str, Any] = {
            "fid_list": [fid],
            "title": name,
            "url_type": 1,
            "expired_type": 4 if permanent else 1,
        }
        if password:
            payload["passcode"] = password

        response = self._post("/share", payload)
        data = response.get("data") or {}
        share_id = str(data.get("share_id") or "")
        if not share_id:
            raise StorageError(f"创建分享失败: {response}")

        return ShareLink(
            url=f"https://pan.quark.cn/s/{share_id}",
            platform="夸克网盘",
            password=password,
            extraction_code=password,
            permanent=permanent,
        )

    def close(self) -> None:
        self.session.close()