import json
from pathlib import Path, PurePosixPath
import tempfile
import threading
import unittest
from unittest.mock import Mock

from tool.processing_history import PendingUpload, pending_outputs, run_once, uploaded
from tool.site_publish import Delivery, ReviewSite


class DeliveryRetryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.archive = self.root / "test.7z.lz4"
        self.archive.write_bytes(b"archive")
        self.cloud = Mock(directory=PurePosixPath("/Cosfan"))
        self.site = ReviewSite("https://example.org", "test")
        self.report = Mock()
        self.delivery = Delivery(self.cloud, self.site, self.root)

    def retry(self):
        # A fresh object, as when the user restarts the app.
        delivery = Delivery(self.cloud, self.site, self.root)
        return delivery.send(self.archive, "", [], self.report, retry=True, require_receipt=True)

    def test_failed_steps_resume_without_repeating_prior_actions(self):
        first = self.root / "first.avif"
        second = self.root / "second.avif"
        first.write_bytes(b"one")
        second.write_bytes(b"two")
        self.cloud.upload.side_effect = [RuntimeError("31061"), "/Cosfan/remote"]
        self.cloud.share.side_effect = [RuntimeError("share"), {"url": "test"}]
        self.site.post = Mock(side_effect=[
            {"url": "first"}, RuntimeError("preview"), {"url": "second"},
            RuntimeError("submit"), {"id": 42, "status": "PENDING"},
        ])

        def operation():
            try:
                return self.delivery.send(self.archive, "original", [first, second], self.report)
            except Exception as exc:
                raise PendingUpload(str(exc), self.archive) from exc

        with self.assertRaises(PendingUpload):
            run_once(self.root, [first, second], operation, self.report, threading.Lock(), False)
        self.assertEqual(pending_outputs(self.root), [(str(first), str(self.archive))])
        with self.assertRaisesRegex(RuntimeError, "share"):
            self.retry()
        with self.assertRaisesRegex(RuntimeError, "preview"):
            self.retry()
        first.unlink()
        with self.assertRaisesRegex(RuntimeError, "submit"):
            self.retry()
        second.unlink()
        self.assertIn("#42", self.retry())
        self.assertIn("#42", self.retry())
        self.assertEqual(self.cloud.upload.call_count, 2)
        self.assertEqual(self.cloud.share.call_count, 2)
        self.assertEqual(self.site.post.call_count, 5)
        payload = json.loads(self.site.post.call_args.args[1])
        self.assertEqual(payload["images"], ["first", "second"])
        self.assertEqual(payload["title"], "original")
        self.assertEqual(payload["downloads"], [{"url": "test"}])
        uploaded(self.root, self.archive)
        self.assertEqual(pending_outputs(self.root), [])

    def test_changed_archive_does_not_silently_start_new_delivery(self):
        self.cloud.upload.side_effect = RuntimeError("failed")
        with self.assertRaises(RuntimeError):
            self.delivery.send(self.archive, "title", [], self.report)
        self.archive.write_bytes(b"different data")
        with self.assertRaisesRegex(RuntimeError, "原上传记录"):
            self.retry()
        self.cloud.upload.assert_called_once()

    def test_legacy_receipt_with_share_does_not_require_cloud_access(self):
        directory = self.root / "deliveries"
        directory.mkdir()
        path = directory / Delivery.receipt_name(self.archive, self.cloud.directory)
        path.write_text(json.dumps({"title": "test", "images": [], "remote": "/saved",
                                    "share": {"url": "saved"}}), encoding="utf8")
        self.site.post = Mock(return_value={"id": 42, "status": "PENDING"})
        delivery = Delivery(None, self.site, self.root, directory=self.cloud.directory)
        self.assertIn("#42", delivery.send(self.archive, "", [], self.report,
                                         retry=True, require_receipt=True))
        self.site.post.assert_called_once()

    def test_title_and_role_feedback_on_retry(self):
        self.cloud.upload.return_value = "/saved"
        self.cloud.share.return_value = {"url": "saved"}
        self.site.post = Mock(side_effect=[RuntimeError("offline"), {
            "id": 42, "status": "PENDING", "workName": "星空", "characterName": "小白",
        }])
        with self.assertRaises(RuntimeError):
            self.delivery.send(self.archive, "__小雨_  _星空＿小白__", [], self.report)
        result = self.retry()
        self.assertIn("角色 小白", result)
        for call in self.site.post.call_args_list:
            self.assertEqual(json.loads(call.args[1])["title"], "小雨 星空 小白")
