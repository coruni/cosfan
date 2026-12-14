"""百度个人 Cookie 模式测试：用假 Session 校验接口与参数，不联网。"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlsplit

from app.netdisk.baidu import PCS_UPLOAD, WEB_API, WEB_SHARE_CREATE, BaiduStorage


class FakeResponse:
    def __init__(self, payload, status: int = 200) -> None:
        self._payload = payload
        self.status_code = status
        self.text = json.dumps(payload)

    def json(self):
        return self._payload


class FakeStream:
    def __init__(self, data: bytes) -> None:
        self.data = data
        self.headers = {"Content-Length": str(len(data))}
        self.status_code = 200

    def __enter__(self):
        return self

    def __exit__(self, *_args) -> None:
        pass

    def raise_for_status(self) -> None:
        pass

    def iter_content(self, chunk_size: int = 1024 * 1024):
        for index in range(0, len(self.data), chunk_size):
            yield self.data[index : index + chunk_size]


class FakeSession:
    """按 URL 路由的假 requests.Session。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.headers: dict[str, str] = {}
        self.dlink_body = b"downloaded-bytes"

    def _path(self, url: str) -> str:
        path = urlsplit(url).path
        if url == "https://d.pcs.baidu.com/x":
            return "dlink"
        if url == PCS_UPLOAD:
            return "pcs-upload"
        return path

    def _route(self, method: str, url: str, params, data, files):
        path = self._path(url)
        if path == "dlink":
            return FakeStream(self.dlink_body)
        table = {
            "/api/quota": {"errno": 0, "used": 100, "total": 1000},
            "/api/list": {
                "errno": 0,
                "list": [
                    {
                        "server_filename": "resource.7z.lz4",
                        "fs_id": 123,
                        "isdir": 0,
                        "size": 10,
                        "path": "/backup/resource.7z.lz4",
                    }
                ],
            },
            "/api/create": {"errno": 0, "fs_id": 123},
            "/api/precreate": {"errno": 0, "uploadid": "up-1", "block_list": []},
            "/api/filemetas": {
                "errno": 0,
                "info": [{"dlink": "https://d.pcs.baidu.com/x"}],
            },
            "/api/gettemplatevariable": {"errno": 0, "result": {"bdstoken": "bdstoken123"}},
        }
        if path == "pcs-upload":
            return FakeResponse({"errno": 0, "md5": "abc"})
        if urlsplit(url).netloc == "pan.baidu.com" and path.startswith("/share/create"):
            return FakeResponse({"errno": 0, "shorturl": "1share", "pwd": "abcd"})
        if path in table:
            return FakeResponse(table[path])
        return FakeResponse({"errno": 404, "show_msg": f"unexpected {method} {url}"}, 404)

    def get(self, url, params=None, headers=None, timeout=None, **_kwargs):
        self.calls.append({"method": "GET", "url": url, "params": params, "headers": headers})
        return self._route("GET", url, params, None, None)

    def post(self, url, params=None, data=None, files=None, headers=None, timeout=None, **_kwargs):
        self.calls.append(
            {
                "method": "POST",
                "url": url,
                "params": params,
                "data": data,
                "files": files,
                "headers": headers,
            }
        )
        return self._route("POST", url, params, data, files)

    def close(self) -> None:
        pass


class BaiduWebModeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.storage = BaiduStorage(
            {"cookie": "BDUSS=test-cookie"},
            remote_dir="/backup",
        )
        self.fake = FakeSession()
        self.storage.session = self.fake
        self._tmp = tempfile.TemporaryDirectory()

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _calls(self, path: str) -> list[dict]:
        return [
            call
            for call in self.fake.calls
            if urlsplit(call["url"]).path == path
        ]

    def test_mode_prefers_cookie(self) -> None:
        self.assertEqual(self.storage.mode, "cookie")
        self.assertEqual(
            BaiduStorage({"access_token": "t"}).mode, "token"
        )
        self.assertEqual(BaiduStorage({}).mode, "")

    def test_check_and_quota_use_web_api(self) -> None:
        self.assertTrue(self.storage.check())
        self.assertEqual(self.storage.quota(), (100, 1000))
        calls = self._calls("/api/quota")
        self.assertTrue(calls)
        self.assertEqual(calls[0]["params"]["app_id"], "250528")
        self.assertEqual(calls[0]["headers"]["Cookie"], "BDUSS=test-cookie")

    def test_list_dir_parses_web_list(self) -> None:
        entries = self.storage.list_dir("/backup")
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0].name, "resource.7z.lz4")
        self.assertEqual(entries[0].entry_id, "123")
        self.assertEqual(entries[0].path, "/backup/resource.7z.lz4")

    def test_ensure_dir_creates_each_level(self) -> None:
        self.storage.ensure_dir("/backup/a/b")
        creates = [call for call in self._calls("/api/create")]
        self.assertEqual(len(creates), 3)
        paths = [call["data"]["path"] for call in creates]
        self.assertEqual(paths, ["/backup", "/backup/a", "/backup/a/b"])
        self.assertTrue(all(call["data"]["isdir"] == 1 for call in creates))

    def test_upload_cookie_flow(self) -> None:
        local = Path(self._tmp.name) / "resource.7z.lz4"
        local.write_bytes(b"x" * 1024)
        report = self.storage.upload(local)
        self.assertTrue(report.ok)
        self.assertEqual(report.remote_path, "/backup/resource.7z.lz4")
        self.assertTrue(self._calls("/api/precreate"))
        self.assertEqual(
            len([call for call in self.fake.calls if call["url"] == PCS_UPLOAD]), 1
        )
        create = self._calls("/api/create")
        self.assertTrue(create)
        self.assertEqual(create[-1]["data"]["uploadid"], "up-1")
        self.assertEqual(create[-1]["data"]["target_path"], "/backup")

    def test_direct_link_by_path(self) -> None:
        link = self.storage.direct_link("/backup/resource.7z.lz4")
        self.assertEqual(link, "https://d.pcs.baidu.com/x")
        call = self._calls("/api/filemetas")[0]
        self.assertEqual(call["params"]["target"], json.dumps(["/backup/resource.7z.lz4"]))

    def test_download_by_path(self) -> None:
        local = Path(self._tmp.name) / "out.bin"
        report = self.storage.download("/backup/resource.7z.lz4", local)
        self.assertTrue(report.ok, report.message)
        self.assertEqual(local.read_bytes(), self.fake.dlink_body)

    def test_create_share_cookie_flow(self) -> None:
        link = self.storage.create_share("/backup/resource.7z.lz4")
        self.assertTrue(link.url.endswith("/s/1share"))
        self.assertEqual(link.extraction_code, "abcd")
        share = self._calls("/share/create")
        self.assertTrue(share)
        self.assertEqual(share[0]["data"]["fid_list"], "[123]")
        self.assertEqual(share[0]["data"]["bdstoken"], "bdstoken123")


if __name__ == "__main__":
    unittest.main()
