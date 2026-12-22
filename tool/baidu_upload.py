"""百度网盘 PCS 上传。凭证仅用于到百度网盘 的 HTTPS 请求。"""
import hashlib
import http.client
import json
from pathlib import Path, PurePosixPath
import re
import secrets
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import urlencode


_UPLOAD_LOCK = threading.Lock()
BLOCK = 8 * 1024 * 1024
# Baidu accepts up to 32 MB per part (super members) and allows 4 concurrent
# parts per file. Use the largest part for chunked uploads and saturate the
# concurrency limit so large files finish in as few round trips as possible.
MAX_BLOCK = 32 * 1024 * 1024
MIN_BLOCK = 4 * 1024 * 1024
PARALLEL = 4
DEFAULT_TIMEOUT = 300
MIN_TIMEOUT = 10
MAX_TIMEOUT = 3600
MAX_ATTEMPTS = 4
# Files above this size are always uploaded as chunks so a dropped connection
# only retries one part instead of restarting the whole transfer.
DIRECT_LIMIT = 16 * 1024**2
DIRECT_FALLBACK_LIMIT = 2_000_000_000


def _block_size(size, preferred=None):
    """Use Baidu's largest part size (or the configured one); keep >=2 parts."""
    limit = MAX_BLOCK if preferred is None else min(MAX_BLOCK, preferred)
    return max(1, min(limit, (size + 1) // 2))


def remote_filename(filename, collision=""):
    """Normalize only the remote basename, keeping the two-layer archive extension."""
    extension = ".7z.lz4" if filename.lower().endswith(".7z.lz4") else Path(filename).suffix
    if not re.fullmatch(r"\.[a-zA-Z0-9]{1,12}(?:\.lz4)?", extension):
        extension = ""
    stem = filename[:-len(extension)] if extension else filename
    # Keep letters in all languages, combining marks, numbers and common album punctuation.
    stem = "".join(c if unicodedata.category(c)[0] in "LNM" or c in "-.()[]（）【】·"
                   else " " for c in unicodedata.normalize("NFC", stem))
    stem = re.sub(r"\s+", " ", stem).strip(" .")
    tag = hashlib.sha256(filename.encode("utf8")).hexdigest()[:10]
    if not any(c.isalnum() for c in stem):
        stem = f"archive-{tag}"
    if re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])", stem.split(".")[0].strip(), re.I):
        stem = "archive-" + stem
    tail = (f" ({collision})" if collision else "") + extension
    # Leave room for server-side disambiguation and never split UTF-8 characters.
    if len((stem + tail).encode("utf8")) > 240:
        tail = "-" + tag + tail
        stem = stem.encode("utf8")[:240 - len(tail.encode("utf8"))].decode("utf8", "ignore").rstrip(" .")
    return stem + tail


class UploadError(RuntimeError):
    pass


class RemoteConflict(UploadError):
    """PCS 31061 may refer to a temporary block or the final destination."""


def _network_reason(exc):
    """Explain a dropped upload connection without hiding the original error."""
    if isinstance(exc, TimeoutError) or getattr(exc, "winerror", None) == 10060:
        return "网络操作超时"
    if isinstance(exc, ConnectionResetError) or getattr(exc, "winerror", None) in (10053, 10054, 10058):
        return "连接被网盘或中间网络重置（Errno 10054）"
    return "连接中断"


class BaiduDrive:
    def __init__(self, credential, directory, block_size=None, timeout=None, parallel=None):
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
        if block_size is not None and (
                isinstance(block_size, bool) or not isinstance(block_size, int)
                or not 1024**2 <= block_size <= MAX_BLOCK):
            raise ValueError("分片大小需为 1-32 MB 之间的整数")
        self.block_size = block_size
        if timeout is not None and (
                isinstance(timeout, bool) or not isinstance(timeout, (int, float))
                or not MIN_TIMEOUT <= timeout <= MAX_TIMEOUT):
            raise ValueError(f"超时时间需为 {MIN_TIMEOUT}-{MAX_TIMEOUT} 秒之间的数字")
        self.timeout = DEFAULT_TIMEOUT if timeout is None else timeout
        if parallel is not None and (
                isinstance(parallel, bool) or not isinstance(parallel, int)
                or not 1 <= parallel <= PARALLEL):
            raise ValueError(f"并发连接数需为 1-{PARALLEL} 之间的整数")
        self.parallel = PARALLEL if parallel is None else parallel

    def _request(self, method, *, data=None, chunk=None, source=None, **params):
        endpoint = "quota" if method == "info" else "file"
        query = urlencode(dict(method=method, app_id="778750", **params))
        url = f"/rest/2.0/pcs/{endpoint}?{query}"
        headers = {"Cookie": self._cookie, "User-Agent": "softxm;netdisk"}
        body = None
        if chunk is not None or source is not None:
            boundary = secrets.token_hex(16)
            headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
            # The target is carried by the path parameter. Avoid a shared "file"
            # name for unrelated multipart transfers.
            prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                      f'filename="{secrets.token_hex(12)}"\r\nContent-Type: application/octet-stream\r\n\r\n').encode()
            suffix = f"\r\n--{boundary}--\r\n".encode()
            if source is None:
                headers["Content-Length"] = str(len(prefix) + len(chunk) + len(suffix))

                def multipart():
                    yield prefix
                    yield chunk
                    yield suffix

                body = multipart()
            else:
                size, blocks = source
                headers["Content-Length"] = str(len(prefix) + size + len(suffix))

                def multipart():
                    yield prefix
                    yield from blocks
                    yield suffix

                body = multipart()
        elif data is not None:
            headers["Content-Type"] = "application/x-www-form-urlencoded"
            body = urlencode({"param": json.dumps(data)}).encode()
        conn = http.client.HTTPSConnection("pcs.baidu.com", timeout=self.timeout)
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
            if code == 31061:
                stage = "临时分片" if params.get("type") == "tmpfile" else "目标文件"
                raise RemoteConflict(f"网盘 {method} {stage}已存在（HTTP {response.status}，错误码 31061）")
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
        conn = http.client.HTTPSConnection("pan.baidu.com", timeout=self.timeout)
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

    def _direct(self, local, size, remote, report):
        digest = hashlib.md5(usedforsecurity=False)

        def blocks():
            with local.open("rb") as stream:
                remaining = size
                while remaining:
                    block = stream.read(min(1024**2, remaining))
                    if not block:
                        raise UploadError("上传期间本地文件被截断")
                    digest.update(block)
                    remaining -= len(block)
                    yield block
                    report(f"{local.name}  {1 - remaining / size:.1%}")

        result = self._request("upload", path=remote, ondup="newcopy", source=(size, blocks()))
        if str(result.get("md5", "")).lower() != digest.hexdigest():
            raise UploadError("上传数据校验失败")
        return result

    def _parts(self, local, size, report):
        block = _block_size(size, self.block_size)
        workers = min(self.parallel, max(1, (size + block - 1) // block))
        while True:
            try:
                return self._upload_parts(local, size, report, block, workers)
            except (OSError, http.client.HTTPException) as exc:
                if workers > 1:
                    # Concurrent connections competing for a slow uplink can make
                    # each request long enough for Baidu to reset it; retry with
                    # fewer streams before giving up.
                    workers = max(1, workers // 2)
                    report(f"{local.name}  {_network_reason(exc)}，降为 {workers} 路并发重试")
                    time.sleep(2)
                    continue
                raise UploadError(
                    f"分片上传失败：{_network_reason(exc)}（{exc}）。已自动拆片、重试并降为单连接仍未成功；"
                    "请检查网络或代理是否拦截大文件上传，或在百度网盘面板调小分片大小、加大超时后重试"
                ) from exc

    def _upload_parts(self, local, size, report, block, workers):
        split_floor = min(MIN_BLOCK, block)
        ranges = [(offset, min(block, size - offset)) for offset in range(0, size, block)]
        done = 0
        lock = threading.Lock()
        report(f"{local.name}  共 {len(ranges)} 片，每片最大 {block / 1024**2:.0f}MB，并发 {workers}")

        def upload_range(offset, length):
            with local.open("rb") as stream:
                stream.seek(offset)
                data = stream.read(length)
            if len(data) != length:
                raise UploadError("上传期间本地文件被截断")
            digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
            attempt = 0
            while True:
                try:
                    result = self._request("upload", chunk=data, type="tmpfile")
                    break
                except RemoteConflict:
                    if attempt:
                        raise
                    report(f"{local.name}  临时分片冲突，换用新名称重试")
                except (OSError, http.client.HTTPException):
                    if length > split_floor and attempt >= 1:
                        half = length // 2
                        report(f"{local.name}  分片连接中断，拆成 {half}+{length - half} 字节重试")
                        return (upload_range(offset, half) +
                                upload_range(offset + half, length - half))
                    if attempt >= MAX_ATTEMPTS - 1:
                        raise
                    time.sleep(min(2 ** attempt, 8))
                attempt += 1
            if str(result.get("md5", "")).lower() != digest:
                raise UploadError("上传分片校验失败")
            nonlocal done
            with lock:
                done += length
                report(f"{local.name}  {done / size:.1%}")
            return [digest]

        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="baidu-part") as pool:
            futures = {pool.submit(upload_range, offset, length): index
                       for index, (offset, length) in enumerate(ranges)}
            groups = [None] * len(ranges)
            try:
                for future in as_completed(futures):
                    groups[futures[future]] = future.result()
            except Exception:
                for future in futures:
                    future.cancel()
                raise
        return [digest for group in groups for digest in group]

    def _matching_file(self, remote, local, size):
        rows = self._request("meta", data={"list": [{"path": remote}]}).get("list") or []
        if not rows:
            return None
        row = rows[0]
        if (row.get("path") != remote or row.get("isdir") or
                int(row.get("size", -1)) != size or not row.get("md5")):
            return None
        digest = hashlib.md5(usedforsecurity=False)
        with local.open("rb") as stream:
            while block := stream.read(BLOCK):
                digest.update(block)
        return row if row["md5"].lower() == digest.hexdigest() else None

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
            name = remote_filename(local.name)
            remote = str(self.directory / name)
            if name != local.name:
                report(f"网盘文件名已规范为 {name}")
            hashes = None
            if size > DIRECT_LIMIT:
                report(f"开始分片上传 {local.name}")
                try:
                    hashes = self._parts(local, size, report)
                except RemoteConflict:
                    if size > DIRECT_FALLBACK_LIMIT:
                        raise RemoteConflict("网盘临时分片冲突（31061），文件过大无法改用整包直传，已保留本地成品")
                    report("临时分片冲突（31061），切换为整包直传")

            def check_local():
                after = local.stat()
                if (after.st_size, after.st_mtime_ns) != (size, before.st_mtime_ns):
                    raise UploadError("上传期间本地文件发生变化")

            def finish(target):
                check_local()
                if hashes is None:
                    report(f"开始整包直传 {target}")
                    return self._direct(local, size, target, report)
                return self._request("createsuperfile", path=target, ondup="newcopy",
                                     data={"block_list": hashes})

            try:
                result = finish(remote)
            except RemoteConflict:
                report("网盘存在同名文件，正在核对大小和 MD5")
                result = self._matching_file(remote, local, size)
                if result:
                    report("云端文件与本地一致，复用已有文件")
                else:
                    target = str(self.directory / remote_filename(local.name, secrets.token_hex(4)))
                    report(f"同名文件内容不一致或无法确认，另存为 {target}")
                    result = finish(target)
            check_local()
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
