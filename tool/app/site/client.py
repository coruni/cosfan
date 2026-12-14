"""站点接口客户端。

只走 HTTP，不碰数据库——工具可能跑在任意机器上，
站点端口/域名由用户在设置里填。

认证用 `/api/ingest/*` 的 token（请求头 x-ingest-token），
与站点 configs 表里的 `ingest_token` 对应，不需要登录会话。
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import requests

#: 上传超时要比普通请求宽：一张 4K 图压出来的 avif 也有几百 KB
UPLOAD_TIMEOUT = 120
REQUEST_TIMEOUT = 40

MIME_BY_SUFFIX = {
    ".avif": "image/avif",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
}


class SiteError(Exception):
    """站点交互失败。"""


class SiteAuthError(SiteError):
    """token 无效或站点未配置密钥。"""


@dataclass
class PublishResult:
    """文章入库结果。"""

    article_id: int
    url: str
    created: bool
    entities: dict[str, str]


class SiteClient:
    """一个轻量的站点 API 客户端。"""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = REQUEST_TIMEOUT,
        proxy: dict[str, str] | None = None,
    ) -> None:
        base = (base_url or "").strip().rstrip("/")
        if not base:
            raise SiteError("站点地址为空")
        if not base.startswith(("http://", "https://")):
            base = f"http://{base}"
        self.base_url = base
        self.timeout = timeout
        self.session = requests.Session()
        if proxy:
            self.session.proxies.update(proxy)
        self.session.headers.update(
            {
                "x-ingest-token": (token or "").strip(),
                "User-Agent": "cosfan-tool/1.0",
                "Accept": "application/json",
            }
        )

    # ---------------------------------------------------------------- 内部

    def _parse(self, response: requests.Response) -> dict:
        if response.status_code == 401:
            raise SiteAuthError("站点密钥无效，或未在配置里填写 ingest_token")

        try:
            data = response.json()
        except ValueError:
            raise SiteError(f"站点返回了非 JSON 内容（HTTP {response.status_code}）") from None

        if not isinstance(data, dict):
            raise SiteError("站点返回格式异常")

        if not data.get("ok"):
            message = str(data.get("message") or f"HTTP {response.status_code}")
            raise SiteError(message)

        return data

    def _post(self, path: str, **kwargs) -> dict:
        url = f"{self.base_url}{path}"
        try:
            response = self.session.post(url, timeout=kwargs.pop("timeout", self.timeout), **kwargs)
        except requests.RequestException as exc:
            raise SiteError(f"连接站点失败: {exc}") from exc
        return self._parse(response)

    def _get(self, path: str, params: dict | None = None) -> dict:
        url = f"{self.base_url}{path}"
        try:
            response = self.session.get(url, timeout=self.timeout, params=params)
        except requests.RequestException as exc:
            raise SiteError(f"连接站点失败: {exc}") from exc
        return self._parse(response)

    # ---------------------------------------------------------------- 对外

    def check(self) -> str:
        """探测连通性与密钥。

        故意不走 `_post`：空 body 会被站点判成「标题不能为空」（422），
        那正好说明鉴权已通过，不该当成失败。
        """
        try:
            response = self.session.post(
                f"{self.base_url}/api/ingest/article", json={}, timeout=self.timeout
            )
        except requests.RequestException as exc:
            raise SiteError(f"连接站点失败: {exc}") from exc

        if response.status_code == 401:
            raise SiteAuthError("站点密钥无效，或未在配置里填写 ingest_token")
        if response.status_code >= 500:
            raise SiteError(f"站点返回错误 HTTP {response.status_code}")
        return "连接正常，密钥有效"

    def upload_image(self, path: Path) -> str:
        """上传一张图片，返回站点上的 url。"""
        suffix = path.suffix.lower()
        mime = MIME_BY_SUFFIX.get(suffix, "application/octet-stream")
        try:
            with path.open("rb") as handle:
                data = self._post(
                    "/api/ingest/upload",
                    files={"file": (path.name, handle, mime)},
                    timeout=UPLOAD_TIMEOUT,
                )
        except OSError as exc:
            raise SiteError(f"读不到文件 {path.name}: {exc}") from exc

        url = str(data.get("url") or "")
        if not url:
            raise SiteError("站点没有返回图片地址")
        return url

    def lookup(self, query: str = "") -> dict:
        """查询站点已有的 Coser / 作品 / 角色（含头像、背景、简介）。

        返回 `{ "cosers": [...], "works": [...], "characters": [...] }`；
        query 为空时站点返回前若干条，供下拉建议。
        """
        keyword = (query or "").strip()
        data = self._get("/api/ingest/lookup", params={"q": keyword} if keyword else None)
        return {
            "cosers": list(data.get("cosers") or []),
            "works": list(data.get("works") or []),
            "characters": list(data.get("characters") or []),
        }

    def enrich_character(self, work: str, character: str) -> dict:
        """按作品 + 角色名查询 Bangumi / AniList 资料。"""
        data = self._get(
            "/api/ingest/enrich",
            params={"type": "character", "work": work, "name": character},
        )
        return dict(data.get("data") or {})

    def enrich_coser(self, name: str) -> dict:
        """按名字 / @handle / X 链接查询 Coser 资料。"""
        data = self._get(
            "/api/ingest/enrich",
            params={"type": "coser", "name": name},
        )
        return dict(data.get("data") or {})

    def publish(self, payload: dict) -> PublishResult:
        """提交一篇文章（幂等：同标题同分类会更新而非新建）。"""
        data = self._post("/api/ingest/article", json=payload)
        try:
            article_id = int(data.get("id") or 0)
        except (TypeError, ValueError):
            article_id = 0
        if not article_id:
            raise SiteError("站点没有返回文章 id")
        return PublishResult(
            article_id=article_id,
            url=str(data.get("url") or f"/article/{article_id}"),
            created=bool(data.get("created")),
            entities=dict(data.get("entities") or {}),
        )
