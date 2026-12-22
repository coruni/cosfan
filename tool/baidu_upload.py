"""百度网盘 PCS 上传。凭证仅用于到百度网盘 的 HTTPS 请求。"""
import hashlib
import http.client
import json
from pathlib import Path, PurePosixPath
import re
import secrets
import threading
import time
from urllib.parse import urlencode


_UPLOAD_LOCK = threading.Lock()
BLOCK = 8 * 1024 * 1024


class UploadError(RuntimeError):
    pass


class BaiduDrive:
    def __init__(self, credential, directory):
        raw = credential.strip()
        if raw.lower().startswith("cookie:"):
            raw = raw[7:].strip()
        cookies = {}
        for item in raw.split(";"):
            key, _, value = item.strip().partition("=")
            if key.upper() in ("BDUSS", "STOKEN"):
                cookies[key.upper()] = value.strip().strip('"')
        if not cookies and ";" not in raw and not re.match(r"^\w{1,20}=[^=]", raw):
            cookies["BDUSS"] = raw
        if not cookies.get("BDUSS") or any(not re.fullmatch(r"[!-~]+", v) for v in cookies.values()):
            raise ValueError("请填写 BDUSS，或包含 BDUSS 的网盘 Cookie")
        self.can_share = bool(cookies.get("STOKEN"))
        self._cookie = "; ".join(f"{key}={value}" for key, value in cookies.items())
        directory = directory.strip().replace("\\", "/")
        if not directory.startswith("/") or ".." in directory.split("/") or re.search(r'[\x00-\x1f:*?"<>|]', directory):
            raise ValueError("网盘目录须以 / 开头，不能包含 .. 或特殊字符")
        self.directory = PurePosixPath("/" + directory.lstrip("/"))

    def _request(self, method, *, data=None, chunk=None, **params):
        endpoint = "quota" if method == "info" else "file"
        query = urlencode(dict(method=method, app_id="778750", **params))
        url = f"/rest/2.0/pcs/{endpoint}?{query}"
        headers = {"Cookie": self._cookie, "User-Agent": "softxm;netdisk"}
        body = None
        if chunk is not None:
            boundary = secrets.token_hex(16)
            headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                    'filename="file"\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
            body += chunk + f"\r\n--{boundary}--\r\n".encode()
        elif data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            body = urlencode({"param": json.dumps(data)}).encode()
        conn = http.client.HTTPSConnection("pcs.baidu.com", timeout=180)
        try:
            conn.request("GET" if body is None else "POST", url, body, headers)
            response = conn.getresponse()
            raw = response.read(1024 * 1024)
            if response.status >= 500:
                raise ConnectionError(f"HTTP {response.status}")
            try:
                result = json.loads(raw)
                if not isinstance(result, dict):
                    raise ValueError
                code = int(result.get("error_code") or result.get("errno") or 0)
            except ValueError:
                raise UploadError(f"网盘响应异常（HTTP {response.status}），请检查登录状态") from None
            if method == "mkdir" and code == 31061:
                return result
            if code or response.status != 200:
                raise UploadError(f"网盘 {method} 失败（HTTP {response.status}，错误码 {code}），请检查授权、空间和目录")
            return result
        finally:
            conn.close()

    def _web(self, path, fields=None):
        headers = {"Cookie": self._cookie, "Referer": "https://pan.baidu.com/disk/main",
                   "User-Agent": "Mozilla/5.0", "Accept": "application/json"}
        body = None
        if fields is not None:
            body = urlencode(fields).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        conn = http.client.HTTPSConnection("pan.baidu.com", timeout=45)
        try:
            conn.request("POST" if body else "GET", path, body, headers)
            response = conn.getresponse()
            try:
                result = json.loads(response.read(1024 * 1024))
                code = int(result["errno"])
            except (ValueError, KeyError, TypeError):
                raise UploadError("百度分享授权无效，请更新含 BDUSS 和 STOKEN 的 Cookie") from None
            if response.status != 200 or code:
                raise UploadError(f"百度分享失败（HTTP {response.status}，错误码 {code}），请在百度网盘检查授权或分享限制")
            return result
        finally:
            conn.close()

    def share(self, remote, size):
        with _UPLOAD_LOCK:
            rows = self._request("meta", data={"list": [{"path": remote}]}).get("list") or []
            if not rows or rows[0].get("path") != remote or int(rows[0].get("size", -1)) != size:
                raise UploadError("未找到匹配的网盘成品")
            info = self._web("/api/gettemplatevariable?" + urlencode({
                "fields": '["bdstoken"]', "web": 1, "clienttype": 0, "app_id": 250528,
            }))
            token = (info.get("result") or {}).get("bdstoken")
            if not token:
                raise UploadError("无法获取百度分享授权，请更新网盘 Cookie")
            code = "".join(secrets.choice("abcdefghjkmnpqrstuvwxyz23456789") for _ in range(4))
            params = urlencode({"channel": "chunlei", "clienttype": 0, "web": 1,
                                "app_id": 250528, "bdstoken": token})
            result = self._web("/share/set?" + params, {
                "fid_list": json.dumps([int(rows[0]["fs_id"])]), "schannel": 4,
                "channel_list": "[]", "period": 0, "pwd": code,
            })
            link = result.get("shorturl") or result.get("link") or ""
            if not re.match(r"^https?://(?:pan|yun)\.baidu\.com/", link):
                raise UploadError("百度未返回有效分享地址")
            return {"type": "baidu", "url": link.replace("http://", "https://", 1),
                    "extractionCode": code}

    def check(self):
        info = self._request("info")
        if not info.get("quota"):
            raise UploadError("无法读取百度网盘容量，请更新授权")
        return max(0, int(info["quota"]) - int(info["used"]))

    def upload(self, local, report):
        local = Path(local)
        with _UPLOAD_LOCK:
            before = local.stat()
            size = before.st_size
            if not size:
                raise UploadError("不能上传空文件")
            if self.check() < size:
                raise UploadError("网盘剩余空间不足")
            for folder in [*reversed(self.directory.parents), self.directory]:
                if folder != PurePosixPath("/"):
                    self._request("mkdir", path=str(folder))
            remote = str(self.directory / local.name)
            hashes = []
            single = size <= BLOCK
            report(f"开始上传 {local.name}")
            with local.open("rb") as stream:
                while block := stream.read(BLOCK):
                    params = ({"dir": str(self.directory), "filename": local.name,
                               "ondup": "newcopy"} if single else {"type": "tmpfile"})
                    digest = hashlib.md5(block, usedforsecurity=False).hexdigest()
                    for attempt in range(3):
                        try:
                            result = self._request("upload", chunk=block, **params)
                            break
                        except (OSError, http.client.HTTPException):
                            # 分片可安全重试。直接上传可能已落盘，避免重复创建副本。
                            if single or attempt == 2:
                                raise
                            time.sleep(2 ** attempt)
                    if str(result.get("md5", "")).lower() != digest:
                        raise UploadError("上传数据校验失败")
                    hashes.append(digest)
                    report(f"{local.name}  {stream.tell() / size:.1%}")
            after = local.stat()
            if (after.st_size, after.st_mtime_ns) != (size, before.st_mtime_ns):
                raise UploadError("上传期间本地文件发生变化")
            if not single:
                result = self._request("createsuperfile", path=remote, ondup="newcopy",
                                       data={"block_list": hashes})
            actual = result.get("path")
            if not actual or PurePosixPath(actual).parent != self.directory:
                raise UploadError("未能确认网盘目标路径")
            report(f"正在校验 {actual}")
            for delay in (0, 1, 2):
                if delay:
                    time.sleep(delay)
                try:
                    meta = self._request("meta", data={"list": [{"path": actual}]}).get("list") or []
                except (UploadError, OSError, http.client.HTTPException):
                    if delay == 2:
                        raise
                    continue
                if not meta or meta[0].get("path") != actual or int(meta[0].get("size", -1)) != size:
                    continue
                if result.get("fs_id") and str(meta[0].get("fs_id")) != str(result["fs_id"]):
                    continue
                if result.get("md5") and meta[0].get("md5") and result["md5"].lower() != meta[0]["md5"].lower():
                    continue
                return actual
            raise UploadError("网盘文件信息校验失败，请检查云端文件")
