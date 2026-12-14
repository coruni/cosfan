"""代理配置：地址解析、Telethon 元组、requests 映射、作用域。

不联网，只验证配置怎么翻译成各客户端要用的形式。
"""

from __future__ import annotations

import unittest

from app.core.config import AppSettings
from app.core.proxy import (
    PROXY_SCOPES,
    PROXY_TYPES,
    ProxyError,
    ProxySpec,
    describe_for_log,
    parse_proxy_url,
    proxy_from_settings,
    scope_allows,
)


class ParseProxyUrlTest(unittest.TestCase):
    def test_plain_socks5(self) -> None:
        spec = parse_proxy_url("socks5://127.0.0.1:7890")
        self.assertEqual(spec.kind, "socks5")
        self.assertEqual(spec.host, "127.0.0.1")
        self.assertEqual(spec.port, 7890)
        self.assertEqual(spec.username, "")
        self.assertEqual(spec.password, "")
        self.assertTrue(spec.enabled)

    def test_with_credentials(self) -> None:
        spec = parse_proxy_url("socks5://user:pass@1.2.3.4:1080")
        self.assertEqual(spec.username, "user")
        self.assertEqual(spec.password, "pass")
        self.assertEqual(spec.host, "1.2.3.4")
        self.assertEqual(spec.port, 1080)

    def test_password_with_special_chars(self) -> None:
        # 账号密码里有 @ 与 : ，不能被当成主机名的一部分
        spec = parse_proxy_url("socks5://us@er:p@ss@1.2.3.4:1080")
        self.assertEqual(spec.host, "1.2.3.4")
        self.assertEqual(spec.port, 1080)
        self.assertEqual(spec.username, "us@er")
        self.assertEqual(spec.password, "p@ss")

    def test_http_type(self) -> None:
        spec = parse_proxy_url("http://proxy.example.com:8080")
        self.assertEqual(spec.kind, "http")
        self.assertEqual(spec.host, "proxy.example.com")
        self.assertEqual(spec.port, 8080)

    def test_socks4_type(self) -> None:
        self.assertEqual(parse_proxy_url("socks4://1.2.3.4:1080").kind, "socks4")

    def test_missing_scheme_defaults_to_socks5(self) -> None:
        spec = parse_proxy_url("1.2.3.4:7890")
        self.assertEqual(spec.kind, "socks5")
        self.assertEqual(spec.host, "1.2.3.4")
        self.assertEqual(spec.port, 7890)

    def test_mtproxy_secret_after_hash(self) -> None:
        spec = parse_proxy_url("mtproxy://1.2.3.4:443#thesecret")
        self.assertEqual(spec.kind, "mtproxy")
        self.assertEqual(spec.host, "1.2.3.4")
        self.assertEqual(spec.port, 443)
        self.assertEqual(spec.secret, "thesecret")

    def test_tg_proxy_link(self) -> None:
        # MTProxy 机器分享的标准链接
        spec = parse_proxy_url("tg://proxy?server=1.2.3.4&port=443&secret=YWJj")
        self.assertEqual(spec.kind, "mtproxy")
        self.assertEqual(spec.host, "1.2.3.4")
        self.assertEqual(spec.port, 443)
        self.assertEqual(spec.secret, "YWJj")

    def test_tg_proxy_link_without_server_raises(self) -> None:
        with self.assertRaises(ProxyError):
            parse_proxy_url("tg://proxy?port=443&secret=YWJj")

    def test_empty_raises(self) -> None:
        with self.assertRaises(ProxyError):
            parse_proxy_url("   ")

    def test_unknown_scheme_raises(self) -> None:
        with self.assertRaises(ProxyError):
            parse_proxy_url("ftp://1.2.3.4:21")

    def test_missing_host_raises(self) -> None:
        with self.assertRaises(ProxyError):
            parse_proxy_url("socks5://:1080")

    def test_bad_port_raises(self) -> None:
        with self.assertRaises(ProxyError):
            parse_proxy_url("socks5://1.2.3.4:99999")


class TelethonKwargsTest(unittest.TestCase):
    def test_socks5_tuple_shape(self) -> None:
        spec = parse_proxy_url("socks5://user:pass@1.2.3.4:1080")
        kwargs = spec.telethon_kwargs()
        self.assertNotIn("connection", kwargs)
        # (协议, 地址, 端口, 远程DNS, 账号, 密码)
        self.assertEqual(
            kwargs["proxy"],
            ("socks5", "1.2.3.4", 1080, True, "user", "pass"),
        )

    def test_empty_credentials_become_none(self) -> None:
        spec = parse_proxy_url("socks5://1.2.3.4:1080")
        self.assertEqual(
            spec.telethon_kwargs()["proxy"],
            ("socks5", "1.2.3.4", 1080, True, None, None),
        )

    def test_mtproxy_switches_connection_class(self) -> None:
        spec = parse_proxy_url("mtproxy://1.2.3.4:443#sec")
        kwargs = spec.telethon_kwargs()
        self.assertIn("connection", kwargs)
        self.assertEqual(
            kwargs["connection"].__name__, "ConnectionTcpMTProxyIntermediate"
        )
        # MTProxy 的元组是 (地址, 端口, 密钥)
        self.assertEqual(kwargs["proxy"], ("1.2.3.4", 443, "sec"))

    def test_disabled_spec_gives_no_kwargs(self) -> None:
        self.assertEqual(ProxySpec(kind="socks5", host="", port=0).telethon_kwargs(), {})


class RequestsProxiesTest(unittest.TestCase):
    def test_socks5_mapping(self) -> None:
        spec = parse_proxy_url("socks5://user:pass@1.2.3.4:1080")
        proxies = spec.requests_proxies()
        self.assertEqual(proxies["http"], "socks5://user:pass@1.2.3.4:1080")
        self.assertEqual(proxies["https"], "socks5://user:pass@1.2.3.4:1080")

    def test_credentials_are_url_escaped(self) -> None:
        spec = parse_proxy_url("socks5://us@er:p@ss@1.2.3.4:1080")
        url = spec.requests_proxies()["http"]
        self.assertIn("us%40er", url)
        self.assertIn("p%40ss", url)

    def test_http_mapping(self) -> None:
        spec = parse_proxy_url("http://1.2.3.4:8080")
        self.assertEqual(spec.requests_proxies()["https"], "http://1.2.3.4:8080")

    def test_mtproxy_not_usable_by_requests(self) -> None:
        spec = parse_proxy_url("mtproxy://1.2.3.4:443#sec")
        self.assertEqual(spec.requests_proxies(), {})

    def test_disabled_spec_gives_empty_mapping(self) -> None:
        self.assertEqual(ProxySpec().requests_proxies(), {})


class FromSettingsTest(unittest.TestCase):
    def test_reads_all_fields(self) -> None:
        settings = AppSettings(
            proxy_type="http",
            proxy_host="1.2.3.4",
            proxy_port=8080,
            proxy_username="u",
            proxy_password="p",
            proxy_secret="s",
            proxy_scope="all",
        )
        spec = proxy_from_settings(settings)
        self.assertEqual(spec.kind, "http")
        self.assertEqual(spec.host, "1.2.3.4")
        self.assertEqual(spec.port, 8080)
        self.assertEqual(spec.username, "u")
        self.assertEqual(spec.password, "p")
        self.assertEqual(spec.secret, "s")

    def test_invalid_type_falls_back_to_socks5(self) -> None:
        settings = AppSettings(proxy_type="nonsense", proxy_host="h", proxy_port=1)
        self.assertEqual(proxy_from_settings(settings).kind, "socks5")

    def test_invalid_port_becomes_zero(self) -> None:
        settings = AppSettings(proxy_host="h", proxy_port="not-a-number")
        self.assertEqual(proxy_from_settings(settings).port, 0)

    def test_summary_hides_password(self) -> None:
        spec = ProxySpec(kind="socks5", host="1.2.3.4", port=1080, username="u", password="secret")
        self.assertNotIn("secret", spec.summary())
        self.assertIn("1.2.3.4:1080", spec.summary())

    def test_disabled_when_port_missing(self) -> None:
        self.assertFalse(ProxySpec(host="1.2.3.4", port=0).enabled)
        self.assertFalse(ProxySpec(host="", port=1080).enabled)


class ScopeTest(unittest.TestCase):
    def test_telegram_scope_only_covers_telegram(self) -> None:
        self.assertTrue(scope_allows("telegram", "telegram"))
        self.assertFalse(scope_allows("telegram", "http"))

    def test_all_scope_covers_everything(self) -> None:
        self.assertTrue(scope_allows("all", "telegram"))
        self.assertTrue(scope_allows("all", "http"))

    def test_unknown_scope_falls_back_to_telegram_only(self) -> None:
        self.assertTrue(scope_allows("weird", "telegram"))
        self.assertFalse(scope_allows("weird", "http"))

    def test_log_description(self) -> None:
        spec = ProxySpec(kind="socks5", host="1.2.3.4", port=1080)
        self.assertIn("仅 Telegram", describe_for_log(spec, "telegram"))
        self.assertIn("全部网络请求", describe_for_log(spec, "all"))
        self.assertIn("MTProxy", describe_for_log(
            ProxySpec(kind="mtproxy", host="1.2.3.4", port=443, secret="s"), "all"
        ))
        self.assertIn("未启用", describe_for_log(ProxySpec(), "all"))


class ConstantsTest(unittest.TestCase):
    def test_types_cover_supported_protocols(self) -> None:
        kinds = {key for key, _label in PROXY_TYPES}
        self.assertEqual(kinds, {"socks5", "socks4", "http", "mtproxy"})

    def test_scopes(self) -> None:
        scopes = {key for key, _label in PROXY_SCOPES}
        self.assertEqual(scopes, {"telegram", "all"})


if __name__ == "__main__":
    unittest.main()


class ProxyWiringTest(unittest.TestCase):
    """代理要真的送到客户端手上，而不只是配置里有。"""

    def test_make_client_passes_proxy_to_telethon(self) -> None:
        from unittest.mock import patch

        from app.pipeline.telegram import make_client

        settings = AppSettings(
            telegram_api_id="12345",
            telegram_api_hash="hash",
            proxy_type="socks5",
            proxy_host="1.2.3.4",
            proxy_port=1080,
            proxy_username="u",
            proxy_password="p",
        )
        with patch("telethon.sync.TelegramClient") as client_cls:
            make_client(settings, session_path="/tmp/proxy-test-session")
        _args, kwargs = client_cls.call_args
        self.assertEqual(
            kwargs["proxy"], ("socks5", "1.2.3.4", 1080, True, "u", "p")
        )
        self.assertNotIn("connection", kwargs)

    def test_make_client_without_proxy_has_no_proxy_kwarg(self) -> None:
        from unittest.mock import patch

        from app.pipeline.telegram import make_client

        settings = AppSettings(telegram_api_id="12345", telegram_api_hash="hash")
        with patch("telethon.sync.TelegramClient") as client_cls:
            make_client(settings, session_path="/tmp/proxy-test-session")
        _args, kwargs = client_cls.call_args
        self.assertNotIn("proxy", kwargs)

    def test_storage_adapter_session_uses_proxy(self) -> None:
        from app.core.config import StorageAccount
        from app.netdisk import create as create_storage

        account = StorageAccount(kind="baidu", display_name="百度", enabled=True)
        proxies = {"http": "socks5://1.2.3.4:1080", "https": "socks5://1.2.3.4:1080"}
        adapter = create_storage(account, proxy=proxies)
        try:
            self.assertEqual(adapter.session.proxies["https"], proxies["https"])
        finally:
            adapter.close()

    def test_storage_adapter_without_proxy_is_direct(self) -> None:
        from app.core.config import StorageAccount
        from app.netdisk import create as create_storage

        account = StorageAccount(kind="baidu", display_name="百度", enabled=True)
        adapter = create_storage(account)
        try:
            self.assertEqual(dict(adapter.session.proxies), {})
        finally:
            adapter.close()

    def test_runner_http_proxy_follows_scope(self) -> None:
        from app.pipeline.runner import Pipeline

        base = dict(
            proxy_type="socks5",
            proxy_host="1.2.3.4",
            proxy_port=1080,
        )
        telegram_only = Pipeline(AppSettings(proxy_scope="telegram", **base))
        self.assertEqual(telegram_only._http_proxy(), {})

        everywhere = Pipeline(AppSettings(proxy_scope="all", **base))
        self.assertEqual(
            everywhere._http_proxy()["https"], "socks5://1.2.3.4:1080"
        )

    def test_runner_http_proxy_skips_mtproxy(self) -> None:
        from app.pipeline.runner import Pipeline

        pipeline = Pipeline(
            AppSettings(
                proxy_scope="all",
                proxy_type="mtproxy",
                proxy_host="1.2.3.4",
                proxy_port=443,
                proxy_secret="sec",
            )
        )
        # MTProxy 不是 HTTP 协议，普通请求用不了
        self.assertEqual(pipeline._http_proxy(), {})
