"""Telegram 采集器：链接解析、登录、单条消息 / 频道批量下载。

用假 client 注入，不联网、不需要真实凭据。
"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from app.core.config import AppSettings
from app.pipeline.telegram import (
    TelegramError,
    TelegramSource,
    display_name,
    extract_link,
    is_telegram_link,
    parse_link,
    row_key_of,
    stem_of,
)


class FakeClient:
    """够用的 Telethon 替身。"""

    def __init__(self, *, authorized=True, messages=None):
        self.authorized = authorized
        self.messages = messages or {}
        self.downloaded: list[tuple[object, str]] = []
        self.calls: list[str] = []
        self.code_requests: list[str] = []

    def connect(self):
        self.calls.append("connect")

    def disconnect(self):
        self.calls.append("disconnect")

    def is_user_authorized(self):
        return self.authorized

    def send_code_request(self, phone):
        self.code_requests.append(phone)
        return SimpleNamespace(phone_code_hash="x")

    def sign_in(self, **kwargs):
        if "password" in kwargs and not kwargs["password"]:
            raise TelegramError("no password")
        self.authorized = True
        return SimpleNamespace()

    def get_messages(self, entity, ids=None):
        key = (str(entity), tuple(ids or []))
        return self.messages.get(key, [])

    def iter_messages(self, entity, limit=None):
        key = str(entity)
        return self.messages.get((key, "all"), [])[:limit]

    def download_media(self, message, file=None):
        self.downloaded.append((message, file))
        Path(file).write_bytes(b"fake-media-content")


def fake_message(mid: int, filename: str) -> SimpleNamespace:
    return SimpleNamespace(
        id=mid,
        message="",
        media=SimpleNamespace(),
        file=SimpleNamespace(name=filename, ext=Path(filename).suffix.lstrip(".")),
    )


class TelegramParseTest(unittest.TestCase):
    def test_public_message_link(self) -> None:
        ref = parse_link("https://t.me/mychannel/123")
        self.assertEqual(ref.kind, "message")
        self.assertEqual(ref.entity, "mychannel")
        self.assertEqual(ref.message_id, 123)

    def test_private_message_link_gets_negative_100_prefix(self) -> None:
        ref = parse_link("https://t.me/c/1234567890/42")
        self.assertEqual(ref.entity, -1001234567890)
        self.assertEqual(ref.message_id, 42)

    def test_channel_link_has_no_message_id(self) -> None:
        ref = parse_link("https://t.me/mychannel")
        self.assertEqual(ref.kind, "channel")
        self.assertEqual(ref.message_id, 0)

    def test_link_inside_chinese_text(self) -> None:
        self.assertTrue(is_telegram_link("看这个 https://t.me/foo/7 文件"))
        self.assertEqual(extract_link("前缀 https://t.me/foo/7 后缀"), "https://t.me/foo/7")
        self.assertEqual(parse_link("看这个 https://t.me/foo/7 文件").message_id, 7)

    def test_invalid_link_raises(self) -> None:
        for bad in ("", "https://example.com/a/1", "不是链接"):
            with self.subTest(bad=bad), self.assertRaises(TelegramError):
                parse_link(bad)

    def test_display_name_and_row_key(self) -> None:
        self.assertEqual(display_name("https://t.me/foo"), "@foo")
        self.assertEqual(display_name("https://t.me/c/12345"), "私有频道 12345")
        self.assertEqual(row_key_of("src", 9, 2), "src::tg:9:2")
        self.assertEqual(stem_of("hello world.jpg"), "hello world")


class TelegramSourceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.download_dir = Path(self.tmp.name) / "download"
        cache = Path(self.tmp.name) / "telegram.json"
        from app.pipeline import telegram as tg

        self._orig_cache = tg.CACHE_FILE
        tg.CACHE_FILE = cache
        self.addCleanup(setattr, tg, "CACHE_FILE", self._orig_cache)

    def _source(self, client: FakeClient, settings: AppSettings | None = None) -> TelegramSource:
        return TelegramSource(
            settings=settings or AppSettings(),
            download_dir=self.download_dir,
            client_factory=lambda: client,
        )

    def test_single_message_downloads_one_file(self) -> None:
        msg = fake_message(101, "套图 A.jpg")
        client = FakeClient(messages={("mychannel", (101,)): [msg]})
        logs: list[str] = []
        items = self._source(client).fetch(
            ["https://t.me/mychannel/101"], on_log=logs.append
        )
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0].name, "套图 A")
        self.assertEqual(items[0].meta["telegram_id"], "101")
        self.assertIsNotNone(items[0].local_path)
        self.assertTrue((self.download_dir / "套图 A-101" / "套图 A.jpg").exists())
        self.assertIn("connect", client.calls)
        self.assertIn("disconnect", client.calls)

    def test_channel_expands_to_one_row_per_file(self) -> None:
        msgs = [fake_message(1, "a.jpg"), fake_message(2, "b.jpg"), fake_message(3, "c.jpg")]
        client = FakeClient(messages={("mychannel", "all"): msgs})
        plans: list[tuple[str, list[dict]]] = []
        items = self._source(client).fetch(
            ["https://t.me/mychannel"],
            on_plan=lambda parent, entries: plans.append((parent, entries)),
        )
        self.assertEqual(len(plans), 1)
        self.assertEqual(plans[0][0], "https://t.me/mychannel")
        self.assertEqual(len(plans[0][1]), 3)
        self.assertEqual([e["key"] for e in plans[0][1]], [
            "https://t.me/mychannel::tg:1:0",
            "https://t.me/mychannel::tg:2:1",
            "https://t.me/mychannel::tg:3:2",
        ])
        self.assertEqual(len(items), 3)
        self.assertEqual(len(client.downloaded), 3)

    def test_messages_without_media_are_skipped(self) -> None:
        text_only = SimpleNamespace(id=1, message="hello", media=None, file=None)
        client = FakeClient(messages={("mychannel", "all"): [text_only]})
        items = self._source(client).fetch(["https://t.me/mychannel"])
        self.assertEqual(items, [])
        self.assertEqual(client.downloaded, [])

    def test_login_code_callback_is_used(self) -> None:
        client = FakeClient(authorized=False)
        settings = AppSettings(telegram_phone="+8613800138000")
        codes = iter(["12345"])
        source = TelegramSource(
            settings=settings,
            download_dir=self.download_dir,
            client_factory=lambda: client,
            request_code=lambda: next(codes),
        )
        msg = fake_message(1, "x.jpg")
        client.messages[("mychannel", (1,))] = [msg]
        items = source.fetch(["https://t.me/mychannel/1"])
        self.assertEqual(client.code_requests, ["+8613800138000"])
        self.assertTrue(client.authorized)
        self.assertEqual(len(items), 1)

    def test_channel_limit_config(self) -> None:
        msgs = [fake_message(i, f"{i}.jpg") for i in range(10)]
        client = FakeClient(messages={("mychannel", "all"): msgs})
        settings = AppSettings(telegram_channel_limit=3)
        items = self._source(client, settings).fetch(["https://t.me/mychannel"])
        self.assertEqual(len(items), 3)

    def test_bad_link_is_reported_and_skipped(self) -> None:
        logs: list[str] = []
        items = self._source(FakeClient()).fetch(["https://example.com/not-tg"], on_log=logs.append)
        self.assertEqual(items, [])
        self.assertTrue(any("无法识别" in line for line in logs))

    def test_skip_downloaded_on_second_run(self) -> None:
        msg = fake_message(5, "dup.jpg")
        first = FakeClient(messages={("mychannel", (5,)): [msg]})
        self._source(first).fetch(["https://t.me/mychannel/5"])
        self.assertEqual(len(first.downloaded), 1)

        second = FakeClient(messages={("mychannel", (5,)): [msg]})
        self._source(second).fetch(["https://t.me/mychannel/5"])
        self.assertEqual(len(second.downloaded), 0, "第二次应命中缓存跳过下载")


if __name__ == "__main__":
    unittest.main()
