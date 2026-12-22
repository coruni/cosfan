import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

from tool import baidu_upload as baidu


class DriveTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.local = Path(folder.name) / "测试 Rinka [29P-98MB].7z.lz4"
        self.local.write_bytes(b"0123456789" * 100)
        self.drive = baidu.BaiduDrive("test", "/test file")
        self.remote = str(self.drive.directory / self.local.name)
        self.meta = dict(path=self.remote, size=self.local.stat().st_size, fs_id=123,
                         md5=hashlib.md5(self.local.read_bytes(), usedforsecurity=False).hexdigest())
        self.report = Mock()
        self.calls = []
        self.conflicts = []
        self.existing = self.meta
        self.committed = None
        connection = patch.object(baidu.http.client, "HTTPSConnection", side_effect=self.connect)
        connection.start()
        self.addCleanup(connection.stop)

    def connect(self, host, timeout):
        conn = Mock()

        def request(method, url, body, headers):
            query = {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
            action = query["method"]
            self.calls.append(query)
            result = {}
            status = 200
            if action == "info":
                result = dict(quota=1000000, used=0)
            elif action == "mkdir":
                status, result = 400, dict(error_code=31061)
            elif action == "meta":
                result = {"list": [self.committed or self.existing]}
            else:
                if action == "upload" and "type" not in query:
                    self.assertNotIsInstance(body, bytes)
                    data = b"".join(body)
                    self.assertEqual(len(data), int(headers["Content-Length"]))
                    self.assertEqual(data.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n--", 1)[0],
                                     self.local.read_bytes())
                error = self.conflicts.pop(0) if self.conflicts else None
                if error:
                    status, result = 400, dict(error_code=error)
                elif query.get("type") == "tmpfile":
                    result = {"md5": self.meta["md5"]}
                else:
                    self.assertEqual(query["ondup"], "newcopy")
                    self.committed = result = dict(self.meta, path=query["path"])
            conn.getresponse.return_value = Mock(status=status)
            conn.getresponse.return_value.read.return_value = json.dumps(result).encode()

        conn.request.side_effect = request
        return conn

    def test_direct_path_and_streaming_body(self):
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual(self.calls[2]["path"], self.remote)

    def test_conflict_matching_content_reuses_existing(self):
        self.conflicts = [31061]
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertIsNone(self.committed)

    def test_same_size_different_content_changes_path(self):
        self.conflicts = [31061]
        self.existing = dict(self.meta, md5="0" * 32)
        actual = self.drive.upload(self.local, self.report)
        self.assertNotEqual(actual, self.remote)
        self.assertTrue(actual.endswith(".7z.lz4"))

    @patch.object(baidu, "DIRECT_LIMIT", 100)
    def test_block_conflict_is_not_treated_as_success(self):
        self.conflicts = [31061, 31061]
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual([c.get("type") for c in self.calls if c["method"] == "upload"],
                         ["tmpfile", "tmpfile", None])
        self.assertIsNotNone(self.committed)

    @patch.object(baidu, "DIRECT_LIMIT", 100)
    def test_merge_conflict_reuses_blocks(self):
        self.conflicts = [None, 31061]
        self.existing = dict(self.meta, size=7)
        self.assertNotEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual([c["method"] for c in self.calls].count("createsuperfile"), 2)
        self.assertEqual([c["method"] for c in self.calls].count("upload"), 1)

    def test_non_conflict_error_propagates(self):
        self.conflicts = [31062]
        with self.assertRaisesRegex(baidu.UploadError, "31062"):
            self.drive.upload(self.local, self.report)

    def test_remote_name_preserves_extension_and_does_not_rename_local(self):
        self.local = self.local.rename(self.local.with_name("＿小雨__星空 # % & + 小白 [29P].7z.lz4"))
        actual = self.drive.upload(self.local, self.report)
        self.assertEqual(actual, "/test file/小雨 星空 小白 [29P].7z.lz4")
        self.assertTrue(self.local.exists())

    def test_remote_name_handles_reserved_empty_and_long_names(self):
        self.assertEqual(baidu.remote_filename("CON.7z.lz4"), "archive-CON.7z.lz4")
        self.assertRegex(baidu.remote_filename(' ..:?<>|"*/.7z.lz4'), r"^archive-[0-9a-f]+\.7z\.lz4$")
        long_name = baidu.remote_filename("角色" * 150 + ".7z.lz4", "ab12")
        self.assertLessEqual(len(long_name.encode("utf8")), 240)
        self.assertTrue(long_name.endswith(" (ab12).7z.lz4"))
