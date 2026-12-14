"""百度网盘分享链接下载。

场景：源站给的是一条分享链接（`https://pan.baidu.com/s/1xxxx` + 提取码），
而不是自家网盘里的文件。这时需要：

    1. 用 Cookie 换取分享页信息（shareid / uk / 真实目录）
    2. verify 提交提取码，换取 sekey（访问凭证）
    3. 转存到自己的网盘（transfer）
    4. 再用 BaiduStorage 按 fs_id 下载

为什么必须转存：百度不提供「直接把分享文件下到本地」的公开接口，
官方客户端也是先转存再下载。

⚠️ 依赖网页版 Cookie（关键字段 BDUSS）。Cookie 失效会抛 StorageAuthError。
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import requests

from ..core.process import CancelToken, human_size
from .base import StorageAuthError, StorageError, TransferReport

SHARE_HOST = "https://pan.baidu.com"
#: 分享链接里提取短码
_SHORT_URL_RE = re.compile(r"pan\.baidu\.com/s/([A-Za-z0-9_-]+)")
#: surl 需要去掉开头的 1
SURL_PREFIX = "1"


def parse_share_link(link: str) -> str:
    """从分享链接里取出 surl（短码）。"""
    match = _SHORT_URL_RE.search(link)
    if not match:
        raise StorageError(f"无法识别的百度分享链接: {link}")
    surl = match.group(1)
    if surl.startswith(SURL_PREFIX):
        surl = surl[len(SURL_PREFIX):]
    return surl


def parse_password(text: str) -> str:
    """从 `提取码: abcd` 之类文本里抠出 4 位提取码。"""
    match = re.search(r"(?:提取码|密码|pwd)[:：\s]*([A-Za-z0-9]{4})", text, re.I)
    if match:
        return match.group(1)
    # 文案里只有孤立的 4 位码
    match = re.search(r"\b([A-Za-z0-9]{4})\b", text)
    return match.group(1) if match else ""


class BaiduShareDownloader:
    """分享链接 → 转存 → 下载。"""

    def __init__(
        self,
        cookie: str,
        *,
        save_dir: str = "/我的资源/自动转存",
        retries: int = 3,
        proxy: dict[str, str] | None = None,
    ) -> None:
        if not cookie:
            raise StorageAuthError("百度分享下载需要 Cookie（BDUSS）")
        self.session = requests.Session()
        if proxy:
            self.session.proxies.update(proxy)
        self.session.headers.update(
            {
                "Cookie": cookie,
                "User-Agent": (
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
                ),
                "Referer": SHARE_HOST,
            }
        )
        self.save_dir = save_dir
        self.retries = max(1, retries)

    # ---------------------------------------------------------------- 分享信息

    def share_info(self, surl: str, password: str = "") -> dict[str, Any]:
        """获取分享的基础信息；有提取码时一并提交。"""
        params = {
            "surl": surl,
            "pwd": password,
            "web": 1,
            "clienttype": 0,
            "app_id": 250528,
        }
        response = self.session.get(f"{SHARE_HOST}/s/1{surl}", params={"pwd": password}, timeout=30)
        response.raise_for_status()

        # 页面里嵌了 yunData.SHARE_ID / SHARE_UK 等字段
        html = response.text
        info: dict[str, Any] = {}
        for key, pattern in (
            ("shareid", r"yunData\.SHARE_ID\s*=\s*\"?(\d+)\"?;"),
            ("uk", r"yunData\.SHARE_UK\s*=\s*\"?(\d+)\"?;"),
            ("share_uk", r"\"share_uk\"\s*:\s*\"?(\d+)\"?"),
        ):
            match = re.search(pattern, html)
            if match:
                info[key] = match.group(1)

        if not info.get("shareid") or not info.get("uk"):
            # 退回到接口方式
            api = self.session.get(
                f"{SHARE_HOST}/api/shorturlinfo",
                params={"shorturl": surl, "web": 1, "app_id": 250528},
                timeout=30,
            )
            payload = api.json()
            if payload.get("errno") not in (0, None):
                raise StorageError(f"分享链接无效或已失效: {payload.get('errno')}")
            info["shareid"] = str(payload.get("shareid") or "")
            info["uk"] = str(payload.get("share_uk") or payload.get("uk") or "")

        if not info.get("shareid") or not info.get("uk"):
            raise StorageError("无法解析分享信息，链接可能已失效或需要提取码")

        # 验证提取码，换 sekey
        verify = self.session.post(
            f"{SHARE_HOST}/share/verify",
            params={"surl": surl, "t": 0, "channel": "chunlei", "web": 1, "clienttype": 0, "app_id": 250528},
            data={"pwd": password, "vcode": "", "vcode_str": ""},
            timeout=30,
        )
        verified = verify.json()
        if verified.get("errno") not in (0, None):
            raise StorageError(f"提取码错误或验证失败: {verified.get('errno')}")
        info["sekey"] = verified.get("randsk", "")
        return info

    # ---------------------------------------------------------------- 转存

    def list_share_files(self, info: dict[str, Any]) -> list[dict[str, Any]]:
        """列出分享根目录下的条目，返回带 fs_id 的列表。"""
        response = self.session.get(
            f"{SHARE_HOST}/share/list",
            params={
                "shorturl": parse_share_link(f"{SHARE_HOST}/s/1{info.get('surl', '')}"),
                "root": 1,
                "sekey": info.get("sekey", ""),
                "page": 1,
                "num": 100,
                "dir": "/",
                "t": 0,
                "channel": "chunlei",
                "web": 1,
                "app_id": 250528,
            },
            timeout=30,
        )
        payload = response.json()
        if payload.get("errno") not in (0, None):
            raise StorageError(f"列出分享内容失败: {payload.get('errno')}")
        return payload.get("list", []) or []

    def transfer(self, info: dict[str, Any], fs_ids: list[str], target_dir: str = "") -> None:
        """把分享里的文件转存到自己的网盘。"""
        params = {
            "shareid": info.get("shareid", ""),
            "from": info.get("uk", ""),
            "sekey": info.get("sekey", ""),
            "ondup": "newcopy",
            "async": 1,
            "channel": "chunlei",
            "web": 1,
            "app_id": 250528,
        }
        if target_dir:
            params["path"] = target_dir

        response = self.session.post(
            f"{SHARE_HOST}/share/transfer",
            params=params,
            data={"fsidlist": f"[{','.join(fs_ids)}]", "path": target_dir or self.save_dir},
            timeout=60,
        )
        payload = response.json()
        if payload.get("errno") not in (0, None):
            raise StorageError(f"转存失败: errno={payload.get('errno')} {payload.get('show_msg', '')}")

    # ---------------------------------------------------------------- 组合流程

    def fetch(
        self,
        link: str,
        password: str,
        download_dir: Path,
        *,
        storage: Any,
        cancel: CancelToken | None = None,
        on_log: Any = None,
        on_progress: Any = None,
    ) -> list[TransferReport]:
        """分享链接 → 转存 → 下载全部条目到 download_dir。

        storage 是已经登录好的 BaiduStorage，用于按 fs_id 下载。
        """
        surl = parse_share_link(link)
        code = parse_password(password) or password.strip()

        if on_log:
            on_log(f"解析百度分享: {link}（提取码 {code or '无'}）")

        info = self.share_info(surl, code)
        info["surl"] = surl

        entries = self.list_share_files(info)
        if not entries:
            raise StorageError("分享内容为空")

        fs_ids = [str(entry.get("fs_id")) for entry in entries if entry.get("fs_id")]
        if not fs_ids:
            raise StorageError("未能获取分享文件的 fs_id")

        if on_log:
            on_log(f"转存 {len(fs_ids)} 个条目到 {self.save_dir}")
        self.transfer(info, fs_ids)

        # 转存后需要等百度处理完（异步），否则按名字查不到
        import time

        time.sleep(3)

        reports: list[TransferReport] = []
        for entry in entries:
            if cancel is not None:
                cancel.raise_if_cancelled()
            name = entry.get("server_filename", "")
            if entry.get("isdir"):
                if on_log:
                    on_log(f"跳过目录（暂不支持递归下载）: {name}")
                continue

            # 转存后的新 fs_id 需要重新查；这里按路径查自己网盘里的同名文件。
            # 传路径而不是 fs_id：Cookie 模式的网页 filemetas 接口按 target 路径取直链。
            local = download_dir / name
            remote = self._locate_transferred(name)
            if not remote:
                reports.append(TransferReport(ok=False, path=str(local), message=f"转存后未找到: {name}"))
                continue

            if on_log:
                on_log(f"下载: {name} ({human_size(int(entry.get('size', 0) or 0))})")
            reports.append(
                storage.download(remote, local, cancel=cancel, on_progress=on_progress, on_log=on_log)
            )

        return reports

    def _locate_transferred(self, name: str) -> str:
        """在转存目录里按文件名找远端路径；没有路径时退回 fs_id。"""
        response = self.session.get(
            "https://pan.baidu.com/api/list",
            params={"dir": self.save_dir, "num": 1000, "page": 1, "order": "name"},
            timeout=30,
        )
        payload = response.json()
        for item in payload.get("list", []) or []:
            if item.get("server_filename") == name:
                path = str(item.get("path") or "")
                return path or str(item.get("fs_id", ""))
        return ""

    def close(self) -> None:
        self.session.close()
