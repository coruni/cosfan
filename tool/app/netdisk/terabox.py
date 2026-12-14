"""TeraBox 分享链接下载（best-effort）。

TeraBox 的网页分享接口和百度网盘同源：``shorturlinfo`` 拿分享信息，
``share/list`` 列目录，``api/download`` 换 dlink，再按 dlink 流式下载。
匿名访问有时会被要求登录；这时在设置页填浏览器里的 ``ndus`` Cookie 即可。

接口是内部接口，随时可能变。所有响应解析都抽成纯函数，失败时给出
errno / 原始消息，不把整条流水线带崩。
"""

from __future__ import annotations

import html as html_lib
import os
import re
import shutil
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

import requests

from ..core.natsort import sanitize_filename
from ..core.process import CancelToken, Cancelled, human_size
from .base import StorageAuthError, StorageError, TransferReport

#: 这些域名的 /s/<surl> 都可能是 TeraBox 分享
TERABOX_ROOTS = (
    "terabox.com",
    "1024tera.com",
    "1024terabox.com",
    "4funbox.com",
    "mirrobox.com",
    "nephobox.com",
    "freeterabox.com",
    "teraboxapp.com",
    "terabox.app",
)

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)
DOWNLOAD_USER_AGENT = "netdisk;P2SP;2.2.60.26"

#: 分享链接里的短码
_SURL_PATH_RE = re.compile(r"/s/([A-Za-z0-9_-]+)")
_PWD_RE = re.compile(r"(?:pwd|password|提取码|密码)\s*[:：=]?\s*([A-Za-z0-9]{3,12})", re.I)

#: 常见 errno 的可读解释
_ERRNO_HINTS = {
    -6: "需要登录或 Cookie 已失效",
    -9: "文件/分享不存在或已失效",
    -62: "需要人机验证或提取码",
    2: "参数错误或分享不存在",
    110: "分享已过期",
    118: "提取码错误",
}


class TeraBoxError(StorageError):
    """TeraBox 接口返回了无法处理的内容。"""


@dataclass(frozen=True)
class ShareRef:
    """一条 TeraBox 分享链接解析后的信息。"""

    surl: str = ""
    candidates: tuple[str, ...] = ()
    pwd: str = ""
    share_url: str = ""
    api_base: str = "https://www.terabox.com"
    direct: bool = False


def is_pikpak(link: str) -> bool:
    """下载页可能返回 PikPak 链接；暂不支持自动下载。"""
    host = (urlsplit(link if "://" in link else "https://" + link).hostname or "").lower()
    return "pikpak" in host or "mypikpak" in link.lower()


def _host_root(host: str) -> str:
    for root in TERABOX_ROOTS:
        if host == root or host.endswith("." + root):
            return root
    return ""


def _api_base_for(host: str) -> str:
    root = _host_root(host)
    return f"https://www.{root}" if root else "https://www.terabox.com"


def parse_share_ref(link: str) -> ShareRef:
    """解析分享链接：短码、候选短码、提取码、API 域名。

    短码是否带前导 ``1`` 在不同 TeraBox 部署上不一致，所以同时准备
    「原样」和「去掉/补上 1」两个候选，请求时依次尝试。
    """
    raw = (link or "").strip()
    if not raw:
        raise StorageError("TeraBox 链接为空")
    candidate = raw if "://" in raw else "https://" + raw
    parts = urlsplit(candidate)
    host = (parts.hostname or "").lower()
    path = unquote(parts.path or "/")
    query = parse_qs(parts.query)

    surl = ""
    match = _SURL_PATH_RE.search(path)
    if match:
        surl = match.group(1)
    else:
        for key in ("surl", "shorturl"):
            values = query.get(key) or []
            if values and values[0]:
                surl = values[0]
                break

    pwd = ""
    for key in ("pwd", "password", "extraction_code"):
        values = query.get(key) or []
        if values and values[0]:
            pwd = values[0]
            break
    if not pwd:
        match = _PWD_RE.search(raw)
        if match:
            pwd = match.group(1)

    if not surl:
        # 不是分享页（可能是接口直接给的 dlink）
        return ShareRef(
            share_url=candidate,
            api_base=_api_base_for(host),
            direct=True,
        )

    candidates = [surl]
    if surl.startswith("1") and len(surl) > 1:
        candidates.append(surl[1:])
    else:
        candidates.append("1" + surl)

    return ShareRef(
        surl=surl,
        candidates=tuple(dict.fromkeys(candidates)),
        pwd=pwd,
        share_url=f"https://www.terabox.com/s/{surl}",
        api_base=_api_base_for(host),
    )


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    text = str(value or "").strip().lower()
    return text in {"1", "true", "yes"}


def normalize_entries(payload: Any) -> list[dict[str, Any]]:
    """把 shorturlinfo / share/list 的响应统一成条目列表。"""
    raw: Any = payload
    if isinstance(payload, dict):
        for key in ("list", "data"):
            value = payload.get(key)
            if isinstance(value, list):
                raw = value
                break
            if isinstance(value, dict) and isinstance(value.get("list"), list):
                raw = value["list"]
                break
    if not isinstance(raw, list):
        return []

    entries: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(
            item.get("server_filename") or item.get("filename") or item.get("name") or ""
        ).strip()
        name = html_lib.unescape(name)
        path = str(item.get("path") or item.get("server_path") or "").strip()
        path = html_lib.unescape(path)
        try:
            size = int(item.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        entries.append(
            {
                "name": name,
                "path": path or ("/" + name if name else "/"),
                "is_dir": _truthy(item.get("isdir", item.get("is_dir"))),
                "size": size,
                "fs_id": str(item.get("fs_id") or item.get("fsid") or ""),
                "dlink": str(item.get("dlink") or ""),
            }
        )
    return entries


def extract_dlink(payload: Any) -> str:
    """从 download / filemetas 响应里取第一个 http 链接。"""
    if isinstance(payload, str):
        return payload if payload.startswith("http") else ""
    if isinstance(payload, list):
        for item in payload:
            found = extract_dlink(item)
            if found:
                return found
        return ""
    if isinstance(payload, dict):
        for key in ("dlink", "downloadLink", "download_link"):
            found = extract_dlink(payload.get(key))
            if found:
                return found
        for key in ("data", "list", "info"):
            found = extract_dlink(payload.get(key))
            if found:
                return found
    return ""


def safe_relative_path(path: str) -> Path:
    """把网盘路径变成安全的本地相对路径，拒绝绝对路径和 ``..``。"""
    text = (path or "").replace("\\", "/").strip().lstrip("/")
    parts = []
    for segment in text.split("/"):
        segment = unquote(segment).strip()
        if not segment or segment in {".", ".."}:
            continue
        cleaned = sanitize_filename(segment, max_length=180)
        if cleaned:
            parts.append(cleaned)
    if not parts:
        raise StorageError(f"无法为网盘路径生成安全的本地路径: {path}")
    return Path(*parts)


def _filename_from_disposition(value: str) -> str:
    """从 Content-Disposition 里取文件名（兼容 filename*=UTF-8''）。"""
    if not value:
        return ""
    match = re.search(r"filename\*\s*=\s*UTF-8''([^;]+)", value, re.I)
    if match:
        return unquote(match.group(1).strip().strip('"'))
    match = re.search(r'filename\s*=\s*"?([^";]+)"?', value, re.I)
    return match.group(1).strip() if match else ""


def _errno_error(payload: dict[str, Any]) -> str:
    try:
        errno = int(payload.get("errno") or 0)
    except (TypeError, ValueError):
        errno = 0
    if errno == 0:
        return ""
    hint = _ERRNO_HINTS.get(errno, "")
    message = str(payload.get("show_msg") or payload.get("message") or "").strip()
    detail = f"errno={errno}"
    if message:
        detail += f" {message}"
    if hint:
        detail += f"（{hint}）"
    return detail


class TeraBoxDownloader:
    """分享链接 → 列目录 → dlink → 流式下载。"""

    def __init__(
        self,
        cookie: str = "",
        *,
        retries: int = 3,
        timeout: int = 60,
        on_log: Callable[[str], None] | None = None,
        proxy: dict[str, str] | None = None,
    ) -> None:
        self.retries = max(1, int(retries))
        self.timeout = max(10, int(timeout))
        self.on_log = on_log
        self.session = requests.Session()
        if proxy:
            self.session.proxies.update(proxy)
        self.session.headers.update(
            {
                "User-Agent": USER_AGENT,
                "Accept": "application/json, text/plain, */*",
                "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
                "Referer": "https://www.terabox.com/",
            }
        )
        cookie = (cookie or "").strip()
        if cookie:
            if "=" in cookie:
                self.session.headers["Cookie"] = cookie
            else:
                # 只填了 token 值时按 ndus 处理
                self.session.cookies.set("ndus", cookie, domain=".terabox.com")

    # ---------------------------------------------------------------- 日志

    def _log(self, message: str) -> None:
        if self.on_log is not None:
            self.on_log(message)

    # ---------------------------------------------------------------- 请求

    def _json(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        try:
            response = self.session.request(
                method,
                url,
                params=params,
                data=data,
                timeout=(10, self.timeout),
                allow_redirects=True,
            )
        except requests.RequestException as exc:
            raise TeraBoxError(f"TeraBox 请求失败: {exc}") from exc

        if response.status_code in (401, 403):
            raise StorageAuthError(
                "TeraBox 拒绝了请求，可能需要在设置页填写浏览器里的 ndus Cookie"
            )
        if response.status_code == 429:
            raise TeraBoxError("TeraBox 限流（HTTP 429），稍后再试")
        content_type = (response.headers.get("content-type") or "").lower()
        if "json" not in content_type and response.text.lstrip().startswith("<"):
            raise TeraBoxError(
                "TeraBox 返回了网页而不是 JSON，可能需要登录或接口已变更"
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise TeraBoxError(f"TeraBox 返回了无法解析的响应: {exc}") from exc
        if not isinstance(payload, dict):
            raise TeraBoxError("TeraBox 返回了意外的响应结构")
        return payload

    # ---------------------------------------------------------------- 分享信息

    def _share_info(self, ref: ShareRef) -> dict[str, Any]:
        """依次尝试候选短码，拿到 sekey / sign / timestamp / 根目录列表。"""
        self._open_share_page(ref)
        last_error = ""
        for index, surl in enumerate(ref.candidates):
            if index:
                self._log(f"换用备用短码重试: {surl}")
            payload = self._json(
                "GET",
                f"{ref.api_base}/api/shorturlinfo",
                params={
                    "shorturl": surl,
                    "root": 1,
                    "web": 1,
                    "app_id": 250528,
                    "clienttype": 0,
                    "channel": "chunlei",
                },
            )
            error = _errno_error(payload)
            if error:
                last_error = error
                continue

            data = payload.get("data") if isinstance(payload.get("data"), dict) else payload
            info: dict[str, Any] = dict(data or {})
            info["surl"] = surl
            info["api_base"] = ref.api_base
            info.setdefault(
                "sekey",
                str(payload.get("sekey") or data.get("sekey") or ""),
            )
            info.setdefault("sign", str(payload.get("sign") or data.get("sign") or ""))
            info.setdefault(
                "timestamp", str(payload.get("timestamp") or data.get("timestamp") or "")
            )

            if ref.pwd:
                self._verify_password(ref, info, surl)
            if not info.get("list"):
                info["list"] = self._list(ref, info, "/")
            return info

        raise StorageError(f"无法解析 TeraBox 分享: {last_error or '链接可能已失效'}")

    def _open_share_page(self, ref: ShareRef) -> None:
        """先访问分享页拿 Cookie；失败不影响后续 API 尝试。"""
        try:
            self.session.get(ref.share_url, timeout=(10, self.timeout))
        except requests.RequestException:
            pass

    def _verify_password(self, ref: ShareRef, info: dict[str, Any], surl: str) -> None:
        payload = self._json(
            "POST",
            f"{ref.api_base}/share/verify",
            params={
                "surl": surl,
                "t": 0,
                "channel": "chunlei",
                "web": 1,
                "clienttype": 0,
                "app_id": 250528,
            },
            data={"pwd": ref.pwd, "vcode": "", "vcode_str": ""},
        )
        error = _errno_error(payload)
        if error:
            raise StorageAuthError(f"TeraBox 提取码验证失败: {error}")
        info["sekey"] = str(payload.get("randsk") or info.get("sekey") or "")

    def _list(self, ref: ShareRef, info: dict[str, Any], dir_path: str) -> list[dict[str, Any]]:
        params: dict[str, Any] = {
            "shorturl": info.get("surl", ""),
            "root": 1,
            "dir": dir_path,
            "sekey": info.get("sekey", ""),
            "page": 1,
            "num": 100,
            "order": "name",
            "desc": 0,
            "web": 1,
            "app_id": 250528,
            "channel": "chunlei",
        }
        if info.get("sign"):
            params["sign"] = info["sign"]
        if info.get("timestamp"):
            params["timestamp"] = info["timestamp"]
        payload = self._json("GET", f"{ref.api_base}/share/list", params=params)
        error = _errno_error(payload)
        if error:
            raise StorageError(f"TeraBox 列出目录失败: {error}")
        # 有些部署在 list 响应里才给 sign / timestamp / sekey
        for key in ("sign", "timestamp", "sekey"):
            if payload.get(key):
                info[key] = str(payload[key])
        return normalize_entries(payload)

    def _dlink(self, ref: ShareRef, info: dict[str, Any], entry: dict[str, Any]) -> str:
        if entry.get("dlink"):
            return entry["dlink"]

        params: dict[str, Any] = {
            "sign": info.get("sign", ""),
            "timestamp": info.get("timestamp", ""),
            "path": entry.get("path", ""),
            "fs_id": entry.get("fs_id", ""),
            "shorturl": info.get("surl", ""),
            "sekey": info.get("sekey", ""),
            "web": 1,
            "app_id": 250528,
            "channel": "chunlei",
        }
        payload = self._json("GET", f"{ref.api_base}/api/download", params=params)
        link = extract_dlink(payload)
        if not link:
            error = _errno_error(payload)
            if error:
                raise StorageAuthError(
                    f"TeraBox 获取直链失败: {error}；可在设置页填 ndus Cookie 后重试"
                )
            raise StorageError("TeraBox 没有返回直链")
        return link

    # ---------------------------------------------------------------- 下载

    def download(
        self,
        link: str,
        dest: Path,
        *,
        cancel: CancelToken | None = None,
        on_progress: Callable[[int, str], None] | None = None,
        on_log: Callable[[str], None] | None = None,
    ) -> TransferReport:
        log = on_log or self._log
        if is_pikpak(link):
            return TransferReport(
                ok=False,
                message="PikPak 链接暂不支持自动下载，请手动处理",
                path=str(dest),
            )

        try:
            ref = parse_share_ref(link)
            dest = Path(dest)
            dest.mkdir(parents=True, exist_ok=True)

            if ref.direct:
                return self._download_direct(
                    ref, dest, cancel=cancel, on_progress=on_progress
                )

            info = self._share_info(ref)
            entries = normalize_entries(info.get("list") or [])
            if not entries:
                entries = self._list(ref, info, "/")

            files: list[dict[str, Any]] = []
            self._walk(ref, info, entries, files, depth=0, log=log)
            if not files:
                return TransferReport(ok=False, message="TeraBox 分享里没有文件", path=str(dest))

            total = sum(int(entry.get("size") or 0) for entry in files)
            self._check_space(dest, total)
            log(f"TeraBox 分享共 {len(files)} 个文件，{human_size(total)}")

            written_total = 0
            for entry in files:
                if cancel is not None:
                    cancel.raise_if_cancelled()
                relative = safe_relative_path(str(entry.get("path") or entry.get("name") or ""))
                local = dest / relative
                expected = int(entry.get("size") or 0)
                if local.exists() and (expected <= 0 or local.stat().st_size == expected):
                    written_total += local.stat().st_size
                    log(f"已存在，跳过: {relative}")
                    continue

                dlink = self._dlink(ref, info, entry)
                log(f"下载: {relative} ({human_size(expected)})")
                self._download_file(
                    dlink,
                    local,
                    expected_size=expected,
                    referer=ref.share_url,
                    cancel=cancel,
                    on_progress=(
                        (lambda pct, detail, name=relative.name: on_progress(
                            int((written_total + expected * pct / 100) / max(1, total) * 100),
                            f"{name} {detail}",
                        ))
                        if on_progress is not None
                        else None
                    ),
                )
                written_total += local.stat().st_size if local.exists() else expected

            if on_progress is not None:
                on_progress(100, f"{len(files)} 个文件")
            return TransferReport(
                ok=True,
                path=str(dest),
                size=written_total,
                message=f"下载 {len(files)} 个文件",
            )
        except Cancelled:
            raise
        except (StorageError, TeraBoxError) as exc:
            return TransferReport(ok=False, path=str(dest), message=str(exc))
        except Exception as exc:  # noqa: BLE001 - 单项失败不应炸掉流水线
            return TransferReport(ok=False, path=str(dest), message=f"TeraBox 下载异常: {exc}")

    def _walk(
        self,
        ref: ShareRef,
        info: dict[str, Any],
        entries: Iterable[dict[str, Any]],
        out: list[dict[str, Any]],
        *,
        depth: int,
        log: Callable[[str], None],
    ) -> None:
        if depth > 12:
            log("TeraBox 目录层级过深，停止递归")
            return
        for entry in entries:
            if entry.get("is_dir"):
                sub = self._list(ref, info, entry.get("path") or "/")
                self._walk(ref, info, sub, out, depth=depth + 1, log=log)
            else:
                out.append(entry)

    def _download_direct(
        self,
        ref: ShareRef,
        dest: Path,
        *,
        cancel: CancelToken | None,
        on_progress: Callable[[int, str], None] | None,
    ) -> TransferReport:
        name = Path(unquote(urlsplit(ref.share_url).path)).name or "download.bin"
        local = dest / sanitize_filename(name, max_length=180)
        local.parent.mkdir(parents=True, exist_ok=True)
        self._download_file(
            ref.share_url,
            local,
            expected_size=0,
            referer=ref.share_url,
            cancel=cancel,
            on_progress=on_progress,
        )
        size = local.stat().st_size if local.exists() else 0
        return TransferReport(ok=True, path=str(local), size=size, message="直接链接下载完成")

    def _download_file(
        self,
        url: str,
        local: Path,
        *,
        expected_size: int,
        referer: str,
        cancel: CancelToken | None,
        on_progress: Callable[[int, str], None] | None,
    ) -> None:
        local.parent.mkdir(parents=True, exist_ok=True)
        part = local.with_name(local.name + ".part")
        last_error: Exception | None = None

        for attempt in range(self.retries):
            if cancel is not None:
                cancel.raise_if_cancelled()
            try:
                headers = {
                    "User-Agent": DOWNLOAD_USER_AGENT,
                    "Referer": referer or "https://www.terabox.com/",
                }
                response = self.session.get(
                    url,
                    headers=headers,
                    stream=True,
                    timeout=(10, max(60, self.timeout)),
                    allow_redirects=True,
                )
                if response.status_code in (401, 403):
                    raise StorageAuthError(
                        "TeraBox 直链下载被拒绝，可能需要更新 ndus Cookie"
                    )
                response.raise_for_status()

                total = int(response.headers.get("Content-Length") or expected_size or 0)
                done = 0
                with part.open("wb") as handle:
                    for chunk in response.iter_content(chunk_size=1024 * 1024):
                        if cancel is not None:
                            cancel.raise_if_cancelled()
                        if not chunk:
                            continue
                        handle.write(chunk)
                        done += len(chunk)
                        if on_progress is not None and total > 0:
                            on_progress(
                                min(100, int(done / total * 100)),
                                f"{human_size(done)}/{human_size(total)}",
                            )

                if expected_size > 0 and part.stat().st_size != expected_size:
                    raise TeraBoxError(
                        f"文件大小不符：期望 {expected_size}，实际 {part.stat().st_size}"
                    )
                os.replace(part, local)
                return
            except (requests.RequestException, TeraBoxError, OSError) as exc:
                last_error = exc
                try:
                    part.unlink(missing_ok=True)
                except OSError:
                    pass
                if attempt < self.retries - 1:
                    time.sleep(1.5 * (attempt + 1))

        raise TeraBoxError(f"下载失败: {last_error}")

    @staticmethod
    def _check_space(dest: Path, total: int) -> None:
        if total <= 0:
            return
        try:
            free = shutil.disk_usage(dest).free
        except OSError:
            return
        if free < total * 1.05:
            raise StorageError(
                f"磁盘空间不足：需要 {human_size(total)}，剩余 {human_size(free)}"
            )

    def close(self) -> None:
        self.session.close()
