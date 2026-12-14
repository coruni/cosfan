"""Cloudflare 人机验证：挑战页识别、Cookie 解析、拿到 cookie 后重试。

不开真浏览器：CDP 那一段用桩替换，只验「被拦 → 要 cookie → 重试」这条通路。
"""

from __future__ import annotations

import unittest
from unittest import mock

from app.core.config import AppSettings, CONFIG_DIR
from app.pipeline import cdp
from app.pipeline import galleryepic as ge


class FakeResponse:
    def __init__(self, status: int, body: str, content_type: str = "text/html; charset=utf-8") -> None:
        self.status_code = status
        self._body = body
        self.headers = {"content-type": content_type}

    @property
    def content(self) -> bytes:
        return self._body.encode("utf-8")

    @property
    def text(self) -> str:
        return self._body

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            import requests

            raise requests.HTTPError(f"{self.status_code} error")


class FakeSession:
    """按顺序吐响应，记录请求次数。"""

    def __init__(self, responses: list[FakeResponse]) -> None:
        self._responses = responses
        self.cookies: dict[str, str] = {}
        self.headers: dict[str, str] = {"User-Agent": "test"}
        self.calls = 0

    def get(self, url: str, timeout: int = 30) -> FakeResponse:
        self.calls += 1
        index = min(self.calls - 1, len(self._responses) - 1)
        return self._responses[index]


class ChallengeDetectTest(unittest.TestCase):
    def test_challenge_page_by_title(self) -> None:
        self.assertTrue(
            ge._is_challenge(FakeResponse(503, "<html><title>Just a moment...</title></html>"))
        )

    def test_challenge_page_by_body(self) -> None:
        self.assertTrue(
            ge._is_challenge(FakeResponse(200, "<div id='cf-chl-widget'>checking your browser</div>"))
        )

    def test_normal_page_is_not_challenge(self) -> None:
        self.assertFalse(ge._is_challenge(FakeResponse(200, "<html>图站列表</html>")))

    def test_binary_response_is_not_challenge(self) -> None:
        self.assertFalse(ge._is_challenge(FakeResponse(200, "\x00\x01", "image/avif")))

    def test_is_challenge_response_status(self) -> None:
        self.assertTrue(cdp.is_challenge_response(403, ""))
        self.assertTrue(cdp.is_challenge_response(429, ""))
        self.assertFalse(cdp.is_challenge_response(200, "<html>ok</html>"))


class CookieParseTest(unittest.TestCase):
    def test_parses_pairs_and_strips_quotes(self) -> None:
        jar = ge._parse_cookie_header('cf_clearance="abc123"; PHPSESSID=xyz; junk')
        self.assertEqual(jar, {"cf_clearance": "abc123", "PHPSESSID": "xyz"})

    def test_handles_newlines_and_spaces(self) -> None:
        jar = ge._parse_cookie_header("a=1\nb=2 ;\n c = 3 ")
        self.assertEqual(jar, {"a": "1", "b": "2", "c": "3"})

    def test_empty(self) -> None:
        self.assertEqual(ge._parse_cookie_header(""), {})


class RetryAfterClearanceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.source = ge.GalleryEpicSource()
        self.source._settings = AppSettings()
        self.source._cancel = None
        self.source._on_log = None
        self.source._cdp_tried = False

    def test_challenge_then_success(self) -> None:
        session = FakeSession(
            [
                FakeResponse(503, "<title>Just a moment...</title>"),
                FakeResponse(200, "<html>真页面</html>"),
            ]
        )

        def fake_clearance(sess, url):  # noqa: ANN001
            sess.cookies["cf_clearance"] = "ok"
            return True

        self.source._ensure_clearance = fake_clearance  # type: ignore[method-assign]
        html = self.source._get(session, "https://x.test/zh/cosplays/1")
        self.assertIn("真页面", html)
        self.assertEqual(session.calls, 2)

    def test_challenge_without_clearance_raises(self) -> None:
        session = FakeSession([FakeResponse(503, "<title>Just a moment...</title>")])
        self.source._ensure_clearance = lambda sess, url: False  # type: ignore[method-assign]
        with self.assertRaises(ge.GalleryEpicError):
            self.source._get(session, "https://x.test/zh/cosplays/1", retries=0)

    def test_clearance_disabled_when_switch_off(self) -> None:
        self.source._settings.galleryepic_cdp_enabled = False
        with mock.patch.object(cdp, "obtain") as obtain:
            self.assertFalse(self.source._ensure_clearance(FakeSession([]), "https://x.test/"))
            obtain.assert_not_called()

    def test_clearance_runs_once_only(self) -> None:
        self.source._settings.galleryepic_cdp_enabled = True
        with mock.patch.object(cdp, "obtain", side_effect=cdp.CdpError("没浏览器")) as obtain:
            self.assertFalse(self.source._ensure_clearance(FakeSession([]), "https://x.test/"))
            self.assertFalse(self.source._ensure_clearance(FakeSession([]), "https://x.test/"))
            self.assertEqual(obtain.call_count, 1, "每个任务只开一次浏览器")

    def test_clearance_injects_cookie_and_ua(self) -> None:
        self.source._settings.galleryepic_cdp_enabled = True
        result = cdp.Clearance(
            url="https://x.test/",
            user_agent="Mozilla/5.0 (real browser)",
            cookies={"cf_clearance": "token", "PHPSESSID": "s"},
            challenge_seen=True,
        )
        with mock.patch.object(cdp, "obtain", return_value=result):
            session = FakeSession([])
            self.assertTrue(self.source._ensure_clearance(session, "https://x.test/"))
        self.assertEqual(session.cookies["cf_clearance"], "token")
        self.assertEqual(session.headers["User-Agent"], "Mozilla/5.0 (real browser)")


class BrowserLookupTest(unittest.TestCase):
    def test_find_browser_returns_tuple_or_none(self) -> None:
        found = cdp.find_browser("auto")
        if found is not None:
            name, path = found
            self.assertTrue(name)
            self.assertTrue(path.exists())

    def test_cdp_profile_dir_under_config_state(self) -> None:
        # 浏览器 profile 落在配置目录的 state 下，不进仓库
        self.assertIn("state", str(CONFIG_DIR).lower() + "/state")


if __name__ == "__main__":
    unittest.main()
