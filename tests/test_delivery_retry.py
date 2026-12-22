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
        self.site = ReviewSite("https://example.org", "test", image_parallel=1)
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


class SiteAuthHeaderTests(unittest.TestCase):
    def test_selectable_auth_header_modes(self):
        self.assertEqual(ReviewSite("https://example.org", "key").auth_header(),
                         ("X-Ingest-Token", "key"))
        self.assertEqual(ReviewSite("https://example.org", "key", auth="X-API-Key").auth_header(),
                         ("X-API-Key", "key"))
        self.assertEqual(ReviewSite("https://example.org", "key", auth="Authorization: Bearer").auth_header(),
                         ("Authorization", "Bearer key"))
        self.assertEqual(ReviewSite("https://example.org", "key", auth="bearer").auth_header(),
                         ("Authorization", "Bearer key"))
        with self.assertRaisesRegex(ValueError, "授权头"):
            ReviewSite("https://example.org", "key", auth="Basic")

    def test_post_sends_selected_header(self):
        from unittest.mock import patch
        with patch("http.client.HTTPSConnection") as connection:
            response = Mock(status=200)
            response.read.return_value = b'{"ok": true}'
            connection.return_value.getresponse.return_value = response
            site = ReviewSite("https://example.org", "key", auth="Authorization: Bearer")
            site.post("article", b"{}", "application/json")
            headers = connection.return_value.request.call_args.args[3]
            self.assertEqual(headers["Authorization"], "Bearer key")
            self.assertNotIn("x-ingest-token", {k.lower(): v for k, v in headers.items()})


class ImageParallelTests(unittest.TestCase):
    def test_images_upload_concurrently_and_keep_order(self):
        import tempfile
        import time
        from pathlib import Path

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        images = []
        for index in range(10):
            path = root / f"{index}.avif"
            path.write_bytes(b"image-" + str(index).encode())
            images.append(path)

        active = 0
        peak = 0
        lock = threading.Lock()
        checkpoints = []

        def fake_post(action, body, content_type):
            nonlocal active, peak
            if action == "article":
                return {"id": 7, "status": "PENDING"}
            start = body.index(b'filename="') + 10
            number = int(body[start:body.index(b".avif", start)])
            with lock:
                active += 1
                peak = max(peak, active)
            time.sleep((10 - number) * 0.005)
            with lock:
                active -= 1
            return {"url": f"u{number - 1}"}

        site = ReviewSite("https://example.org", "test", image_parallel=36)
        site.post = fake_post
        urls = []
        result = site.submit("title", images, {"url": "share"}, Mock(),
                             urls=urls, checkpoint=lambda: checkpoints.append(len(urls)))
        self.assertIn("#7", result)
        self.assertEqual(urls, [f"u{index}" for index in range(10)])
        self.assertGreater(peak, 1)
        self.assertEqual(checkpoints[-1], 10)
        self.assertTrue(all(b >= a for a, b in zip(checkpoints, checkpoints[1:])))

    def test_image_parallel_validation(self):
        for value in (0, 37, True, "4"):
            with self.assertRaisesRegex(ValueError, "图集并发"):
                ReviewSite("https://example.org", "test", image_parallel=value)
        self.assertEqual(ReviewSite("https://example.org", "test", image_parallel=36).image_parallel, 36)
