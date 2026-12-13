"""百度网盘适配器（xpan API）。

上传三步（官方流程，缺一不可）：
    1. precreate  提交元信息 + 每个分块的 md5，换取 uploadid
    2. superfile2 逐块上传，带 uploadid 和 partseq
    3. create     提交 uploadid 与 block_list，文件才真正出现

下载两步：
    1. multimedia?method=filemetas&dlink=1 用 fs_id 换临时直链
    2. 带 `User-Agent: pan.baidu.com` 请求直链（这个 UA 是硬要求，否则 403）

凭据：
    access_token  OAuth 授权码，约 30 天有效
    refresh_token 用于自动续期（可选，但强烈建议配）
    app_key       refresh 时必填
    app_secret    refresh 时必填

注意：百度 4MB 分块是服务端硬编码的，不跟随参数变化。
"""

from __future__ import annotations

import hashlib
import json
import posixpath
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import requests

from ..core.process import CancelToken, human_size
from .base import (
    ProgressCallback,
    RemoteEntry,
    ShareLink,
    StorageAdapter,
    StorageAuthError,
    StorageError,
    TransferReport,
    registry,
)

API = "https://pan.baidu.com/rest/2.0/xpan"
SHARE_API = "https://pan.baidu.com/api/create"
OAUTH_TOKEN = "https://openapi.baidu.com/oauth/2.0/token"
PCS_DOWNLOAD_HOST = "https://d.pcs.baidu.com"
PCS_UPLOAD = "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2"

#: 逻辑方法名 → (路径段, method 查询参数)
#: 百度的接口分散在 xpan 的几个子路径下，直接用 `方法名` 拼 URL 会 404：
#:   precreate/create 在 /xpan/file?method=xxx
#:   list 在 /xpan/multimedia?method=list
_METHOD_PATHS: dict[str, tuple[str, str]] = {
    "precreate": ("file", "precreate"),
    "create": ("file", "create"),
    "list": ("multimedia", "list"),
    "quota": ("quota", "info"),
}

#: 百度服务端固定 4MB 分块
BLOCK_SIZE = 4 * 1024 * 1024

#: 下载直链必须带这个 UA，否则返回 403
DOWNLOAD_UA = "pan.baidu.com"


def _md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def block_list(path: Path, cancel: CancelToken | None = None) -> list[str]:
    """计算每个 4MB 分块的 md5，用于秒传判定与 create。"""
    digests: list[str] = []
    with path.open("rb") as handle:
        while True:
            if cancel is not None:
                cancel.raise_if_cancelled()
            chunk = handle.read(BLOCK_SIZE)
            if not chunk:
                break
            digests.append(_md5(chunk))
    return digests


@registry.register
class BaiduStorage(StorageAdapter):
    kind = "baidu"
    label = "百度网盘"
    required_credentials = ("access_token",)

    def __init__(self, credentials: dict[str, str] | None = None, **kwargs: Any) -> None:
        super().__init__(credentials, **kwargs)
        self.session = requests.Session()
        self.session.headers.update({"User-Agent": "pan.baidu.com"})
        self._expires_at = 0.0
        token = self.credentials.get("access_token", "")
        # access_token 有效期约 30 天，配置里可存 exp（秒级时间戳）
        try:
            self._expires_at = float(self.credentials.get("expires_at", "0") or 0)
        except ValueError:
            self._expires_at = 0.0

    # ---------------------------------------------------------------- 鉴权

    @property
    def access_token(self) -> str:
        token = self.credentials.get("access_token", "")
        if not token:
            raise StorageAuthError("缺少 access_token，请先在设置里完成百度授权")
        return token

    def refresh(self) -> str:
        """用 refresh_token 换新的 access_token。"""
        refresh_token = self.credentials.get("refresh_token", "")
        app_key = self.credentials.get("app_key", "")
        app_secret = self.credentials.get("app_secret", "")
        if not (refresh_token and app_key and app_secret):
            raise StorageAuthError("access_token 已过期，且未配置 refresh_token/app_key/app_secret")

        response = self.session.get(
            OAUTH_TOKEN,
            params={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
                "client_id": app_key,
                "client_secret": app_secret,
            },
            timeout=30,
        )
        payload = response.json()
        if "access_token" not in payload:
            raise StorageAuthError(f"刷新失败: {payload.get('error_description', payload)}")

        self.credentials["access_token"] = payload["access_token"]
        self.credentials["refresh_token"] = payload.get("refresh_token", refresh_token)
        self._expires_at = time.time() + float(payload.get("expires_in", 2592000))
        return payload["access_token"]

    def _call(self, method: str, params: dict[str, Any], *, retry_on_auth: bool = True) -> dict[str, Any]:
        """统一调用 xpan 接口，自动处理 token 过期与限流。"""
        segment, sub_method = _METHOD_PATHS.get(method, (method, ""))
        query = {"access_token": self.access_token}
        if sub_method:
            query["method"] = sub_method
        query.update(params)
        try:
            response = self.session.get(f"{API}/{segment}", params=query, timeout=60)
        except requests.RequestException as exc:
            raise StorageError(f"请求百度接口失败: {exc}") from exc

        if response.status_code in (401, 403) and retry_on_auth:
            self.refresh()
            return self._call(method, params, retry_on_auth=False)

        try:
            payload = response.json()
        except ValueError as exc:
            raise StorageError(f"百度接口返回非 JSON（HTTP {response.status_code}）") from exc

        # errno 0 / 无 errno 都算成功
        errno = payload.get("errno", 0)
        if errno == -6:
            if retry_on_auth:
                self.refresh()
                return self._call(method, params, retry_on_auth=False)
            raise StorageAuthError("百度 access_token 无效且刷新失败")
        if errno not in (0, None):
            raise StorageError(f"百度接口错误 errno={errno}: {payload.get('show_msg', payload)}")
        return payload

    # ---------------------------------------------------------------- 校验

    def check(self) -> bool:
        if self.missing_credentials():
            raise StorageAuthError(f"缺少凭据: {', '.join(self.missing_credentials())}")
        payload = self._call("quota", {"checkexpire": 1, "checkfree": 1})
        if not payload.get("quota"):
            raise StorageAuthError("无法获取网盘空间信息，凭据可能已失效")
        return True

    def quota(self) -> tuple[int, int]:
        """返回 (已用, 总量)，单位字节。"""
        payload = self._call("quota", {"checkexpire": 1, "checkfree": 1})
        return int(payload.get("used", 0) or 0), int(payload.get("total", 0) or 0)

    def ensure_dir(self, remote_dir: str) -> None:
        """逐级创建远端目录。已存在时 create 返回 errno -8，忽略即可。"""
        parts = [p for p in remote_dir.strip("/").split("/") if p]
        current = ""
        for part in parts:
            current = f"{current}/{part}"
            try:
                self._call("create", {"path": current, "isdir": 1, "size": 0})
            except StorageError as exc:
                # -8: 文件已存在；其它错误继续抛
                if "-8" not in str(exc) and "errno=-8" not in str(exc):
                    raise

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
        remote_path = f"{self.remote_dir.rstrip('/')}/{local.name}"

        if on_log:
            on_log(f"百度上传: {local.name} ({human_size(size)}) → {remote_path}")

        self.ensure_dir(self.remote_dir)

        # 1. 计算分块 md5
        if on_log:
            on_log("正在计算分块校验值")
        blocks = block_list(local, cancel)

        # 2. precreate
        precreate = self._call(
            "precreate",
            {
                "path": remote_path,
                "size": size,
                "isdir": 0,
                "autoinit": 1,
                "block_list": json.dumps(blocks),
            },
        )
        upload_id = precreate.get("uploadid", "")
        if not upload_id:
            raise StorageError(f"precreate 未返回 uploadid: {precreate}")

        # 服务端可能返回需要上传的分块；为空表示秒传
        required = precreate.get("block_list")
        if required:
            required_parts = set(required) if isinstance(required, list) else set(range(len(blocks)))
        else:
            required_parts = set(range(len(blocks)))

        # 3. 逐块上传
        total_parts = len(blocks)
        with local.open("rb") as handle:
            index = 0
            while True:
                if cancel is not None:
                    cancel.raise_if_cancelled()
                chunk = handle.read(BLOCK_SIZE)
                if not chunk:
                    break

                if index in required_parts:
                    self._upload_part(remote_path, upload_id, index, chunk)
                    if on_progress and total_parts:
                        percent = int((index + 1) / total_parts * 100)
                        on_progress(percent, f"第 {index + 1}/{total_parts} 块")
                index += 1

        # 4. create 落盘
        created = self._call(
            "create",
            {
                "path": remote_path,
                "size": size,
                "isdir": 0,
                "uploadid": upload_id,
                "block_list": json.dumps(blocks),
            },
        )

        if on_progress:
            on_progress(100, "上传完成")
        if on_log:
            on_log(f"百度上传完成: {remote_path}")

        return TransferReport(
            ok=True,
            path=str(local),
            size=size,
            remote_path=remote_path,
            entry_id=str(created.get("fs_id", "") or ""),
        )

    def _upload_part(self, remote_path: str, upload_id: str, partseq: int, data: bytes) -> None:
        """上传单个分块。失败按 retries 重试，指数退避。

        分片上传走 pcs 域名（官方文档指定），不是 xpan。
        """
        params = {
            "method": "upload",
            "access_token": self.access_token,
            "type": "tmpfile",
            "path": remote_path,
            "uploadid": upload_id,
            "partseq": partseq,
        }

        last_error = ""
        for attempt in range(self.retries):
            try:
                response = self.session.post(
                    PCS_UPLOAD,
                    params=params,
                    files={"file": ("blob", data, "application/octet-stream")},
                    timeout=300,
                )
                payload = response.json()
                if payload.get("md5") or payload.get("errno", 0) == 0:
                    return
                last_error = str(payload.get("show_msg", payload))
            except (requests.RequestException, ValueError) as exc:
                last_error = str(exc)
            time.sleep(min(2 ** attempt, 8))

        raise StorageError(f"分块 {partseq} 上传失败: {last_error}")

    # ---------------------------------------------------------------- 下载

    def list_dir(self, remote_dir: str) -> list[RemoteEntry]:
        """列目录，返回文件条目（含 fs_id）。"""
        payload = self._call("list", {"dir": remote_dir, "order": "name", "limit": 1000})
        entries: list[RemoteEntry] = []
        for item in payload.get("list", []) or []:
            entries.append(
                RemoteEntry(
                    path=item.get("path", ""),
                    name=item.get("server_filename", ""),
                    is_dir=int(item.get("isdir", 0)) == 1,
                    size=int(item.get("size", 0) or 0),
                    entry_id=str(item.get("fs_id", "")),
                )
            )
        return entries

    def create_share(
        self,
        remote_path: str,
        *,
        permanent: bool = True,
        password: str = "",
    ) -> ShareLink:
        """创建分享链接。

        period=0 表示永久有效；pwd 留空则由百度自动生成提取码
        （传 `-` 才是无提取码，这里不用，避免链接被随意爬取）。
        """
        parent = posixpath.dirname(remote_path.rstrip("/")) or "/"
        name = posixpath.basename(remote_path.rstrip("/"))

        fs_id = ""
        try:
            for entry in self.list_dir(parent):
                if entry.name == name and not entry.is_dir:
                    fs_id = entry.entry_id
                    break
        except StorageError:
            fs_id = ""

        if not fs_id:
            raise StorageError(f"远端找不到文件，无法分享: {remote_path}")

        payload = {
            "channel": "chunlei",
            "clienttype": "0",
            "app_id": "250528",
            "web": "1",
            "access_token": self.access_token,
            "period": "0" if permanent else "7",
            "pwd": password or "",
            "fid_list": json.dumps([int(fs_id)]),
            "schannel": "4",
        }
        try:
            response = self.session.post(SHARE_API, data=payload, timeout=30)
            data = response.json()
        except (requests.RequestException, ValueError) as exc:
            raise StorageError(f"创建分享失败: {exc}") from exc

        if data.get("errno") not in (0, None):
            raise StorageError(f"创建分享失败: errno={data.get('errno')} {data.get('show_msg', '')}")

        short = str(data.get("shorturl") or "")
        link = str(data.get("link") or "")
        if short:
            url = f"https://pan.baidu.com/s/{short}"
        elif link:
            url = link
        else:
            raise StorageError("创建分享成功但没有返回链接")

        return ShareLink(
            url=url,
            platform="百度网盘",
            password=str(data.get("pwd") or password or ""),
            extraction_code=str(data.get("pwd") or password or ""),
            permanent=permanent,
        )

    def direct_link(self, fs_id: str) -> str:
        """用 fs_id 换临时下载直链。"""
        payload = self._call("multimedia", {"method": "filemetas", "fsids": f"[{fs_id}]", "dlink": 1})
        items = payload.get("list", []) or []
        if not items:
            raise StorageError(f"未找到 fs_id={fs_id} 的文件信息")
        dlink = items[0].get("dlink", "")
        if not dlink:
            raise StorageError("接口未返回 dlink，可能无下载权限")
        return dlink

    def download(
        self,
        remote: str,
        local: Path,
        *,
        cancel: CancelToken | None = None,
        on_progress: ProgressCallback | None = None,
        on_log: Callable[[str], None] | None = None,
    ) -> TransferReport:
        """按 fs_id 下载。remote 传 fs_id 字符串。

        dlink 有时效（约 8 小时）且只能自身的 UA 访问，
        所以每次下载都重新换取，不复用。
        """
        local.parent.mkdir(parents=True, exist_ok=True)
        last_error = ""

        for attempt in range(self.retries):
            if cancel is not None:
                cancel.raise_if_cancelled()
            try:
                link = self.direct_link(remote)
                headers = {"User-Agent": DOWNLOAD_UA}
                with self.session.get(link, headers=headers, stream=True, timeout=60) as response:
                    response.raise_for_status()
                    total = int(response.headers.get("Content-Length", 0) or 0)
                    received = 0
                    with local.open("wb") as handle:
                        for chunk in response.iter_content(chunk_size=1024 * 1024):
                            if cancel is not None:
                                cancel.raise_if_cancelled()
                            handle.write(chunk)
                            received += len(chunk)
                            if on_progress and total:
                                on_progress(int(received / total * 100), human_size(received))

                size = local.stat().st_size
                if on_log:
                    on_log(f"下载完成: {local.name} ({human_size(size)})")
                return TransferReport(ok=True, path=str(local), size=size, retries=attempt)

            except (requests.RequestException, StorageError) as exc:
                last_error = str(exc)
                if local.exists():
                    local.unlink(missing_ok=True)
                time.sleep(min(2 ** attempt, 8))

        return TransferReport(ok=False, path=str(local), message=f"下载失败: {last_error}", retries=self.retries)

    def close(self) -> None:
        self.session.close()
