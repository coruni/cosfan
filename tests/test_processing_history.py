import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from tool.processing_history import PendingUpload, history, run_once, status_for, uploaded
from tool.tg_download import Downloads, IMG_EXTS, type_allowed
from tool.site_publish import ReviewSite


class ProcessingHistoryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.state = self.root / "state"
        self.lock = threading.Lock()
        self.output = self.root / "result.7z.lz4"

    def process(self, paths, fn):
        return run_once(self.state, paths, fn, lambda _: None, self.lock, False)

    def test_local_and_tg_with_different_names_share_one_job(self):
        files = [self.root / name for name in ("local.zip", "tg.zip")]
        for path in files:
            path.write_bytes(b"same")
        operation = Mock(return_value=self.output)
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(self.process, [path], operation) for path in files]
            self.assertEqual([f.result() for f in futures], [self.output] * 2)
        operation.assert_called_once()
        files[0].unlink()
        files[1].write_bytes(b"changed")
        with history(self.state) as db:
            self.assertEqual(status_for(db, files[0]), "已处理")
            self.assertIsNone(status_for(db, files[1]))
        self.process(files[1:], operation)
        self.assertEqual(operation.call_count, 2)

    def test_queued_failure_can_retry_and_pending_upload_is_not_repacked(self):
        path = self.root / "video.mp4"
        path.write_bytes(b"video")
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        ready = []
        batch = Downloads(None, SimpleNamespace(db=db, log=print), ready.append, None, True)
        db.execute("INSERT INTO downloads VALUES (1, 2, ?, NULL, 1, 1)", (str(path),))
        msg = SimpleNamespace(id=2)
        with history(self.state) as batch.records:
            with self.assertRaises(ValueError):
                self.process([path], Mock(side_effect=ValueError()))
            self.assertEqual(batch.status(1, 2), "处理失败")
            batch.register(1, self.root, msg)
            self.assertEqual(ready, [str(path)])
            with self.assertRaises(PendingUpload):
                self.process([path], Mock(side_effect=PendingUpload("offline", self.output)))
            self.assertEqual(batch.status(1, 2), "待重试上传")
            batch.register(1, self.root, msg)
            self.assertEqual(len(ready), 1)
            uploaded(self.state, self.output)
            path.unlink()
            self.assertEqual(batch.status(1, 2), "已处理")
            self.assertIsNone(batch.register(1, self.root, msg))

    def test_all_volumes_are_recorded_and_a_changed_part_creates_a_new_job(self):
        paths = [self.root / f"set {n:02}.zip" for n in (1, 2)]
        for path in paths:
            path.write_bytes(path.name.encode())
        operation = Mock(return_value=self.output)
        self.process(paths, operation)
        with history(self.state) as db:
            self.assertEqual([status_for(db, p) for p in paths], ["已处理"] * 2)
        paths[1].write_bytes(b"new")
        self.process(paths, operation)
        self.assertEqual(operation.call_count, 2)

    def test_gif_is_downloaded_and_changes_the_package_but_is_not_posted(self):
        folder = self.root / "folder"
        folder.mkdir()
        gif = folder / "extra.GiF"
        gif.write_bytes(b"GIF89a")
        self.assertTrue(type_allowed(gif.name, None))
        self.assertTrue(type_allowed(gif.name, IMG_EXTS))
        operation = Mock(return_value=self.output)
        self.process([folder], operation)
        preview = folder / "image.avif"
        preview.write_bytes(b"preview")
        self.process([folder], operation)
        site = ReviewSite("https://example.org", "test")
        site.post = Mock(side_effect=[{"url": "preview"}, {"status": "PENDING", "id": 1}])
        site.submit("title", [gif, preview], {}, Mock())
        self.assertEqual([call.args[0] for call in site.post.call_args_list], ["upload", "article"])
        self.assertIn(b"preview", site.post.call_args_list[0].args[1])
        gif.unlink()
        self.process([folder], operation)
        self.assertEqual(operation.call_count, 3)
