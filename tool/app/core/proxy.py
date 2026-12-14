"""代理设置：把配置里的代理信息翻译成各客户端要用的形式。

支持四种协议：
    socks5 / socks4 / http   常规代理，Telegram（Telethon）与网盘（requests）都能用
    mtproxy                  Telegram 专用，需要换连接类，普通 HTTP 客户端用不了

为什么单独一个模块：
    Telethon 收的是元组 ``(协议, 地址, 端口, 远程DNS, 账号, 密码)``，
    requests 收的是字典 ``{"http": ..., "https": ...}``，
    MTProxy 还要额外指定 connection 类。三处形式各不相同，
    放在一处翻译，调用方只管说「我要用代理」。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from urllib.parse import quote as urlquote
from urllib.parse import parse_qsl, unquote, urlparse

#: 代理类型：(配置值, 界面标签)
PROXY_TYPES: list[tuple[str, str]] = [
    ("socks5", "SOCKS5"),
    ("socks4", "SOCKS4"),
    ("http", "HTTP"),
    ("mtproxy", "MTProxy"),
]

#: 代理适用范围：(配置值, 界面标签)
PROXY_SCOPES: list[tuple[str, str]] = [
    ("telegram", "仅 Telegram"),
    ("all", "全部网络请求"),
]


class ProxyError(ValueError):
    """代理配置不合法。"""


@dataclass(frozen=True)
class ProxySpec:
    """一个代理的完整描述。"""

    kind: str = "socks5"
    host: str = ""
    port: int = 0
    username: str = ""
    password: str = ""
    #: MTProxy 密钥（十六进制或 base64）
    secret: str = ""

    @property
    def is_mtproxy(self) -> bool:
        return self.kind == "mtproxy"

    @property
    def enabled(self) -> bool:
        """地址和端口都填了才算可用。"""
        return bool(self.host.strip()) and self.port > 0

    def summary(self) -> str:
        """给人看的一行摘要（不含密码）。"""
        if not self.enabled:
            return "未配置"
        auth = f"{self.username}@" if self.username else ""
        return f"{self.kind}://{auth}{self.host}:{self.port}"

    # ---------------------------------------------------------------- Telethon

    def telethon_kwargs(self) -> dict[str, Any]:
        """Telethon 的 TelegramClient 关键字参数。

        普通代理走 ``proxy`` 元组；MTProxy 要把 connection 换成
        ``ConnectionTcpMTProxyIntermediate``，否则连不上。
        """
        if not self.enabled:
            return {}
        if self.is_mtproxy:
            from telethon.network.connection.tcpmtproxy import (
                ConnectionTcpMTProxyIntermediate,
            )

            return {
                "connection": ConnectionTcpMTProxyIntermediate,
                # MTProxy 的元组是 (地址, 端口, 密钥)
                "proxy": (self.host, self.port, self.secret),
            }
        return {
            "proxy": (
                self.kind,
                self.host,
                self.port,
                True,  # 远程 DNS 解析，交给代理做
                self.username or None,
                self.password or None,
            )
        }

    # ---------------------------------------------------------------- requests

    def requests_proxies(self) -> dict[str, str]:
        """requests 的 proxies 字典。空字典表示不走代理。"""
        if not self.enabled or self.is_mtproxy:
            # MTProxy 不是 HTTP 代理，requests 用不了
            return {}
        auth = ""
        if self.username:
            auth = f"{urlquote(self.username, safe='')}:{urlquote(self.password, safe='')}@"
        url = f"{self.kind}://{auth}{self.host}:{self.port}"
        return {"http": url, "https": url}


def parse_proxy_url(text: str) -> ProxySpec:
    """解析代理地址。

    兼容几种常见写法：
        socks5://host:port
        socks5://user:pass@host:port
        http://host:port
        mtproxy://host:port#secret        （MTProxy 密钥跟在 # 后）
        tg://proxy?server=host&port=443&secret=xxx   （MTProxy 机器给的链接）
        host:port                         （缺协议按 socks5）
    """
    raw = (text or "").strip()
    if not raw:
        raise ProxyError("代理地址为空")

    # MTProxy 机器分享的标准链接
    if raw.lower().startswith("tg://"):
        return _parse_tg_link(raw)

    secret = ""
    if "#" in raw:
        raw, _, secret = raw.partition("#")

    if "://" not in raw:
        raw = f"socks5://{raw}"

    parsed = urlparse(raw)
    kind = (parsed.scheme or "socks5").lower()
    if kind not in {"socks5", "socks4", "http", "mtproxy"}:
        raise ProxyError(f"不支持的代理类型: {kind}")

    host = (parsed.hostname or "").strip()
    if not host:
        raise ProxyError("代理地址缺少主机名")
    try:
        # urlparse 的 .port 越界时会自己抛 ValueError
        port = int(parsed.port or 0)
    except ValueError as exc:
        raise ProxyError(f"代理端口不合法: {exc}") from exc
    if not 0 < port < 65536:
        raise ProxyError(f"代理端口超出范围: {port}")

    return ProxySpec(
        kind=kind,
        host=host,
        port=port,
        username=unquote(parsed.username or ""),
        password=unquote(parsed.password or ""),
        secret=secret.strip(),
    )


def _parse_tg_link(raw: str) -> ProxySpec:
    """解析 ``tg://proxy?server=host&port=443&secret=xxx``。

    这是 MTProxy 机器给出的链接格式，secret 通常是 base64。
    """
    parsed = urlparse(raw)
    query = dict(parse_qsl(parsed.query))
    host = (query.get("server") or "").strip()
    if not host:
        raise ProxyError("MTProxy 链接缺少 server 参数")
    try:
        port = int(query.get("port") or 0)
    except ValueError as exc:
        raise ProxyError(f"代理端口不合法: {query.get('port')}") from exc
    if not 0 < port < 65536:
        raise ProxyError(f"代理端口超出范围: {port}")
    return ProxySpec(
        kind="mtproxy",
        host=host,
        port=port,
        secret=(query.get("secret") or "").strip(),
    )


def proxy_from_settings(settings: Any) -> ProxySpec:
    """从 AppSettings 读出代理配置。"""
    scope = str(getattr(settings, "proxy_scope", "telegram") or "telegram")
    if scope not in {"telegram", "all"}:
        scope = "telegram"
    kind = str(getattr(settings, "proxy_type", "socks5") or "socks5").lower()
    if kind not in {"socks5", "socks4", "http", "mtproxy"}:
        kind = "socks5"
    try:
        port = int(getattr(settings, "proxy_port", 0) or 0)
    except (TypeError, ValueError):
        port = 0
    return ProxySpec(
        kind=kind,
        host=str(getattr(settings, "proxy_host", "") or "").strip(),
        port=port,
        username=str(getattr(settings, "proxy_username", "") or "").strip(),
        password=str(getattr(settings, "proxy_password", "") or ""),
        secret=str(getattr(settings, "proxy_secret", "") or "").strip(),
    )


def scope_allows(scope: str, target: str) -> bool:
    """代理在哪个范围生效。

    target 取 "telegram" 或 "http"：
        scope = telegram  只有 Telegram 用代理
        scope = all      Telegram 与普通 HTTP 请求都用代理
    """
    scope = (scope or "telegram").strip().lower()
    if scope == "all":
        return True
    return target == "telegram"


def describe_for_log(spec: ProxySpec, scope: str) -> str:
    """日志里说明代理怎么生效。"""
    if not spec.enabled:
        return "未启用代理"
    if spec.is_mtproxy:
        return f"MTProxy 代理 {spec.host}:{spec.port}（仅 Telegram）"
    if (scope or "").strip().lower() == "all":
        return f"代理 {spec.summary()}（全部网络请求）"
    return f"代理 {spec.summary()}（仅 Telegram）"


__all__ = [
    "PROXY_SCOPES",
    "PROXY_TYPES",
    "ProxyError",
    "ProxySpec",
    "describe_for_log",
    "parse_proxy_url",
    "proxy_from_settings",
    "scope_allows",
]
