"""免验证 CDN 预览图模式测试：用本地 HTTP 服务代替 CDN。"""

from __future__ import annotations

import functools
import http.server
import tempfile
import threading
import unittest
from pathlib import Path

import requests

import app.pipeline.galleryepic as ge
from app.pipeline.galleryepic import GalleryEpicCache, GalleryEpicSource


class _ImageHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args) -> None:  # noqa: D102
        pass

    def guess_type(self, path):  # noqa: ANN001
        return "image/avif"


class PreviewModeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.serve = self.root / "serve"
        self.serve.mkdir()
        self.payloads = {
            "img0": b"avif-0-" * 100,
            "img1": b"avif-1-" * 100,
        }
        for name, data in self.payloads.items():
            (self.serve / name).write_bytes(data)

        handler = functools.partial(_ImageHandler, directory=str(self.serve))
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]

        self._old_base = ge.PREVIEW_BASE
        ge.PREVIEW_BASE = f"http://127.0.0.1:{self.port}"

    def tearDown(self) -> None:
        ge.PREVIEW_BASE = self._old_base
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self._tmp.cleanup()

    def test_downloads_previews_and_records_mode(self) -> None:
        target = self.root / "work" / "gallery"
        cache = GalleryEpicCache(self.root / "state" / "galleryepic.json")
        logs: list[str] = []
        progress: list[int] = []
        session = requests.Session()
        self.addCleanup(session.close)

        source = GalleryEpicSource()
        item = source._collect_previews(
            42,
            raw="11123",
            detail_url="https://galleryepic.xyz/zh/cosplay/42",
            download_url="https://galleryepic.xyz/zh/download/cosplay/42",
            cosplay={"id": 42, "images": ["img0", "img1"], "photo": 2},
            name="test-gallery",
            target=target,
            cache=cache,
            session=session,
            cancel=None,
            on_log=logs.append,
            on_progress=lambda pct, _d: progress.append(pct),
        )

        self.assertIsNotNone(item)
        assert item is not None
        self.assertEqual(item.local_path, target)
        self.assertEqual((target / "001.avif").read_bytes(), self.payloads["img0"])
        self.assertEqual((target / "002.avif").read_bytes(), self.payloads["img1"])
        self.assertFalse((target / "001.avif.part").exists())
        self.assertEqual(progress[-1], 100)
        self.assertEqual(item.meta["platform"], "cdn")
        manifest = cache.download(42)
        self.assertEqual(manifest.get("mode"), "cdn")
        self.assertEqual(manifest.get("files"), 2)

    def test_skips_existing_files(self) -> None:
        target = self.root / "work" / "gallery"
        target.mkdir(parents=True)
        (target / "001.avif").write_bytes(self.payloads["img0"])
        # 把 CDN 指到不存在的端口，已存在的文件不应再请求
        ge.PREVIEW_BASE = "http://127.0.0.1:1"
        cache = GalleryEpicCache(self.root / "state" / "galleryepic.json")
        session = requests.Session()
        self.addCleanup(session.close)
        source = GalleryEpicSource()
        item = source._collect_previews(
            43,
            raw="11123",
            detail_url="https://galleryepic.xyz/zh/cosplay/43",
            download_url="https://galleryepic.xyz/zh/download/cosplay/43",
            cosplay={"id": 43, "images": ["img0"], "photo": 1},
            name="test-gallery-2",
            target=target,
            cache=cache,
            session=session,
            cancel=None,
            on_log=lambda _m: None,
            on_progress=lambda _p, _d: None,
        )
        self.assertIsNotNone(item)

    def test_no_images_returns_none(self) -> None:
        cache = GalleryEpicCache(self.root / "state" / "galleryepic.json")
        session = requests.Session()
        self.addCleanup(session.close)
        source = GalleryEpicSource()
        item = source._collect_previews(
            44,
            raw="11123",
            detail_url="",
            download_url="",
            cosplay={"id": 44, "images": []},
            name="empty",
            target=self.root / "work" / "empty",
            cache=cache,
            session=session,
            cancel=None,
            on_log=lambda _m: None,
            on_progress=lambda _p, _d: None,
        )
        self.assertIsNone(item)


if __name__ == "__main__":
    unittest.main()
