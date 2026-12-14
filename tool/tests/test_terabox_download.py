"""TeraBox 下载器流式写盘测试：用本地 HTTP 服务代替网盘直链。"""

from __future__ import annotations

import functools
import http.server
import tempfile
import threading
import unittest
from pathlib import Path

from app.netdisk.terabox import TeraBoxDownloader


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args) -> None:  # noqa: D102 - 测试里不刷屏
        pass


class TeraBoxDirectDownloadTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.payload = b"galleryepic-test-" * 20000
        (self.root / "sample.bin").write_bytes(self.payload)

        handler = functools.partial(_QuietHandler, directory=str(self.root))
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{port}/sample.bin"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self._tmp.cleanup()

    def test_direct_link_download(self) -> None:
        dest = self.root / "out"
        progress: list[int] = []
        downloader = TeraBoxDownloader()
        self.addCleanup(downloader.close)
        report = downloader.download(
            self.url,
            dest,
            on_progress=lambda percent, _detail: progress.append(percent),
        )
        self.assertTrue(report.ok, report.message)
        target = dest / "sample.bin"
        self.assertTrue(target.exists())
        self.assertEqual(target.read_bytes(), self.payload)
        self.assertFalse((dest / "sample.bin.part").exists())
        self.assertTrue(progress)
        self.assertEqual(progress[-1], 100)


if __name__ == "__main__":
    unittest.main()
