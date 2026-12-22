import hashlib
import json
import threading
import time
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
        self.parts = []
        self.merges = []
        self.tmp_errors = []
        self.post_errors = []
        self.part_failure = None
        self.part_delay = 0
        self.active = 0
        self.max_active = 0
        self.lock = threading.Lock()
        self.existing = self.meta
        self.committed = None
        self.timeouts = []
        connection = patch.object(baidu.http.client, "HTTPSConnection", side_effect=self.connect)
        connection.start()
        self.addCleanup(connection.stop)

    def take_error(self, errors):
        with self.lock:
            return errors.pop(0) if errors else None

    def connect(self, host, timeout):
        self.timeouts.append(timeout)
        conn = Mock()

        def request(method, url, body, headers):
            query = {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
            action = query["method"]
            self.calls.append(query)
            result = {}
            status = 200
            if action == "info":
                result = dict(quota=100_000_000, used=0)
            elif action == "mkdir":
                status, result = 400, dict(error_code=31061)
            elif action == "meta":
                result = {"list": [self.committed or self.existing]}
            elif action == "upload" and "type" in query:
                data = b"".join(body) if not isinstance(body, bytes) else body
                self.assertEqual(len(data), int(headers["Content-Length"]))
                head, _, rest = data.partition(b"\r\n\r\n")
                payload = rest.rsplit(b"\r\n--", 1)[0]
                with self.lock:
                    self.active += 1
                    self.max_active = max(self.max_active, self.active)
                try:
                    if self.part_delay:
                        time.sleep(self.part_delay)
                    error = self.part_failure(payload) if self.part_failure else None
                    if isinstance(error, BaseException):
                        raise error
                    error = error or self.take_error(self.tmp_errors)
                    if error:
                        status, result = 400, dict(error_code=error)
                    else:
                        with self.lock:
                            self.parts.append(payload)
                        result = {"md5": hashlib.md5(payload, usedforsecurity=False).hexdigest()}
                finally:
                    with self.lock:
                        self.active -= 1
            else:
                if action == "upload":
                    self.assertNotIsInstance(body, bytes)
                    data = b"".join(body)
                    self.assertEqual(len(data), int(headers["Content-Length"]))
                    payload = data.split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n--", 1)[0]
                    self.assertEqual(payload, self.local.read_bytes())
                else:
                    self.assertEqual(query["ondup"], "newcopy")
                    blocks = json.loads(parse_qs(body.decode())["param"][0])["block_list"]
                    with self.lock:
                        self.merges.append(blocks)
                error = self.take_error(self.post_errors)
                if error:
                    status, result = 400, dict(error_code=error)
                elif action == "upload":
                    self.committed = result = dict(self.meta, path=query["path"])
                else:
                    self.committed = result = dict(self.meta, path=query["path"])
            conn.getresponse.return_value = Mock(status=status)
            conn.getresponse.return_value.read.return_value = json.dumps(result).encode()

        conn.request.side_effect = request
        return conn

    def test_direct_path_and_streaming_body(self):
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual(self.calls[2]["path"], self.remote)

    def test_conflict_matching_content_reuses_existing(self):
        self.post_errors = [31061]
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertIsNone(self.committed)

    def test_same_size_different_content_changes_path(self):
        self.post_errors = [31061]
        self.existing = dict(self.meta, md5="0" * 32)
        actual = self.drive.upload(self.local, self.report)
        self.assertNotEqual(actual, self.remote)
        self.assertTrue(actual.endswith(".7z.lz4"))

    @patch.object(baidu, "DIRECT_LIMIT", 100)
    def test_block_conflict_is_not_treated_as_success(self):
        self.tmp_errors = [31061] * 4
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual([c.get("type") for c in self.calls if c["method"] == "upload"],
                         ["tmpfile", "tmpfile", "tmpfile", "tmpfile", None])
        self.assertIsNotNone(self.committed)

    @patch.object(baidu, "DIRECT_LIMIT", 100)
    def test_merge_conflict_reuses_blocks(self):
        self.post_errors = [31061]
        self.existing = dict(self.meta, size=7)
        self.assertNotEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual(len(self.merges), 2)
        self.assertEqual([c["method"] for c in self.calls].count("upload"), 2)
        self.assertTrue(all(len(part) == 500 for part in self.parts))

    @patch.object(baidu, "DIRECT_LIMIT", 100)
    @patch.object(baidu, "MAX_BLOCK", 4096)
    @patch.object(baidu, "PARALLEL", 4)
    def test_large_upload_uses_max_block_in_parallel_and_keeps_order(self):
        self.local.write_bytes(bytes(range(256)) * 40)
        self.meta = dict(path=self.remote, size=self.local.stat().st_size, fs_id=123,
                         md5=hashlib.md5(self.local.read_bytes(), usedforsecurity=False).hexdigest())
        self.part_delay = 0.03
        self.assertEqual(self.drive.upload(self.local, self.report), self.remote)
        self.assertEqual(sorted(len(part) for part in self.parts), [2048, 4096, 4096])
        self.assertGreaterEqual(self.max_active, 2)
        data = self.local.read_bytes()
        expected = [hashlib.md5(data[i:i + 4096], usedforsecurity=False).hexdigest()
                    for i in (0, 4096, 8192)]
        self.assertEqual(self.merges, [expected])

    @patch.object(baidu, "MAX_BLOCK", 4096)
    @patch.object(baidu, "MIN_BLOCK", 1024)
    @patch.object(baidu.time, "sleep", lambda *_: None)
    def test_interrupted_part_splits_into_smaller_parts(self):
        data = bytes(range(256)) * 48
        self.local.write_bytes(data)
        self.part_failure = lambda payload: (
            ConnectionResetError(10054, "远程主机强迫关闭了一个现有的连接")
            if len(payload) == 4096 else None)
        hashes = self.drive._parts(self.local, len(data), self.report)
        self.assertEqual(sorted(len(part) for part in self.parts), [2048] * 6)
        expected = [hashlib.md5(data[i:i + 2048], usedforsecurity=False).hexdigest()
                    for i in range(0, len(data), 2048)]
        self.assertEqual(hashes, expected)

    @patch.object(baidu, "DIRECT_LIMIT", 100)
    def test_configured_block_size_is_respected(self):
        size = 2_621_440  # 2.5 MB -> 1 MB + 1 MB + 0.5 MB
        self.local.write_bytes(b"x" * size)
        self.meta = dict(path=self.remote, size=size, fs_id=123,
                         md5=hashlib.md5(self.local.read_bytes(), usedforsecurity=False).hexdigest())
        drive = baidu.BaiduDrive("test", "/test file", block_size=1024**2)
        self.assertEqual(drive.upload(self.local, self.report), self.remote)
        self.assertEqual(sorted(len(part) for part in self.parts),
                         [512 * 1024, 1024**2, 1024**2])

    def test_block_size_validation(self):
        for value in (512 * 1024, 0, 64 * 1024**2, True, "8"):
            with self.assertRaisesRegex(ValueError, "分片大小"):
                baidu.BaiduDrive("test", "/test file", block_size=value)

    def test_timeout_and_parallel_validation(self):
        self.assertEqual(self.drive.timeout, baidu.DEFAULT_TIMEOUT)
        self.assertEqual(self.drive.parallel, 4)
        for value in (5, 3601, True, "300"):
            with self.assertRaisesRegex(ValueError, "超时时间"):
                baidu.BaiduDrive("test", "/test file", timeout=value)
        for value in (0, 5, True, "2"):
            with self.assertRaisesRegex(ValueError, "并发"):
                baidu.BaiduDrive("test", "/test file", parallel=value)
        drive = baidu.BaiduDrive("test", "/test file", timeout=600, parallel=1)
        self.assertEqual((drive.timeout, drive.parallel), (600, 1))

    def test_configured_timeout_is_passed_to_connections(self):
        drive = baidu.BaiduDrive("test", "/test file", timeout=600)
        drive.upload(self.local, self.report)
        self.assertTrue(self.timeouts)
        self.assertEqual(set(self.timeouts), {600})

    @patch.object(baidu.time, "sleep", lambda *_: None)
    def test_connection_reset_lowers_concurrency_and_retries(self):
        self.local.write_bytes(b"x" * 100)
        drive = baidu.BaiduDrive("test", "/test file", block_size=1024**2)
        seen = []

        def fake(local, size, report, block, workers):
            seen.append(workers)
            if len(seen) == 1:
                raise ConnectionResetError(10054, "远程主机强迫关闭了一个现有的连接")
            return ["digest"]

        with patch.object(drive, "_upload_parts", side_effect=fake):
            self.assertEqual(drive._parts(self.local, 100, self.report), ["digest"])
        self.assertEqual(seen, [2, 1])

    @patch.object(baidu.time, "sleep", lambda *_: None)
    def test_exhausted_connection_resets_report_actionable_error(self):
        self.local.write_bytes(b"x" * 100)
        drive = baidu.BaiduDrive("test", "/test file", block_size=1024**2)
        with patch.object(drive, "_upload_parts",
                          side_effect=ConnectionResetError(10054, "reset")):
            with self.assertRaisesRegex(baidu.UploadError, "10054.*分片大小"):
                drive._parts(self.local, 100, self.report)

    def test_max_block_is_used_for_typical_archive(self):
        self.assertEqual(baidu._block_size(98 * 1024**2), 32 * 1024**2)
        self.assertEqual(baidu._block_size(20 * 1024**2), 10 * 1024**2)
        self.assertEqual(baidu._block_size(20 * 1024**2, 4 * 1024**2), 4 * 1024**2)

    def test_non_conflict_error_propagates(self):
        self.post_errors = [31062]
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
