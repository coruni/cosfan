"""TeraBox 采集源接线测试：直接链接下载后应产出可采集项。"""

from __future__ import annotations

import functools
import http.server
import tempfile
import threading
import unittest
from pathlib import Path

from app.core.config import AppSettings
from app.pipeline.collector import TeraBoxSource, make_source


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args) -> None:  # noqa: D102 - 测试里不刷屏
        pass


class TeraBoxSourceTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.payload = b"terabox-source-test-" * 1000
        (self.root / "gallery.bin").write_bytes(self.payload)

        handler = functools.partial(_QuietHandler, directory=str(self.root))
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{port}/gallery.bin"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self._tmp.cleanup()

    def test_source_kind_registered(self) -> None:
        self.assertEqual(AppSettings().terabox_cookie, "")
        source = make_source("terabox", download_dir=self.root / "dl")
        self.assertIsInstance(source, TeraBoxSource)

    def test_fetch_direct_link(self) -> None:
        logs: list[str] = []
        source = make_source(
            "terabox",
            download_dir=self.root / "dl",
            terabox_cookie="",
            proxy={},
            retries=1,
        )
        items = source.fetch([self.url], on_log=logs.append)
        self.assertEqual(len(items), 1, logs)
        item = items[0]
        self.assertEqual(item.origin, self.url)
        self.assertEqual(item.name, "gallery")
        self.assertIsNotNone(item.local_path)
        assert item.local_path is not None
        self.assertTrue(item.local_path.exists())
        self.assertEqual(item.local_path.read_bytes(), self.payload)


if __name__ == "__main__":
    unittest.main()
